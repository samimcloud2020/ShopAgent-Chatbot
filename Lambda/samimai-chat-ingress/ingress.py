import base64
import json
import logging
import os
import time
import uuid
from datetime import datetime, timezone
from cases import case_route
import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

log = logging.getLogger()
log.setLevel(logging.INFO)

REGION = os.getenv("AWS_REGION", "us-east-1")
TASKS_TABLE = os.getenv("TASKS_TABLE", "samimai-chat-tasks")
QUOTA_TABLE = os.getenv("QUOTA_TABLE", "samimai-chat-quota")
WORKER_FUNCTION = os.getenv("WORKER_FUNCTION", "samimai-chat-worker")
ALLOWED_ORIGIN = os.getenv("ALLOWED_ORIGIN", "https://samimai.in")
QUOTA_LIMIT = int(os.getenv("QUOTA_LIMIT", "500"))
SESSION_GENERATION = os.getenv("SESSION_GENERATION", "openai-v1")

config = Config(
    region_name=REGION,
    connect_timeout=4,
    read_timeout=10,
    retries={"total_max_attempts": 2, "mode": "standard"},
)

ddb = boto3.resource("dynamodb", config=config)
tasks = ddb.Table(TASKS_TABLE)
quota = ddb.Table(QUOTA_TABLE)
lambda_client = boto3.client("lambda", config=config)


def response(code, body):
    return {
        "statusCode": code,
        "headers": {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
            "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
            "Access-Control-Allow-Headers": "authorization,content-type",
            "Cache-Control": "no-store",
            "Vary": "Origin",
        },
        "body": "" if code == 204 else json.dumps(body),
    }


def request_path(event):
    ctx = event.get("requestContext") or {}
    path = (
        event.get("rawPath")
        or (ctx.get("http") or {}).get("path")
        or event.get("path")
        or ""
    ).rstrip("/")

    stage = ctx.get("stage")
    if stage and path.startswith(f"/{stage}/"):
        path = path[len(stage) + 1:]
    return path


def parse_body(event):
    raw = event.get("body") or "{}"
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw, validate=True).decode("utf-8")
    body = raw if isinstance(raw, dict) else json.loads(raw)
    if not isinstance(body, dict):
        raise ValueError("Expected a JSON object")
    return body


def parse_groups(value):
    if isinstance(value, list):
        return {str(group).strip() for group in value}
    if not isinstance(value, str):
        return set()
    try:
        groups = json.loads(value)
        if isinstance(groups, list):
            return {str(group).strip() for group in groups}
    except ValueError:
        pass
    return set(value.strip("[]").replace(",", " ").split())


def conversation_ids(body, sub):
    conversation_id = body.get("session_id")
    if conversation_id is None or conversation_id == "":
        conversation_id = str(uuid.uuid4())

    if not isinstance(conversation_id, str):
        raise ValueError("session_id must be text")
    conversation_id = conversation_id.strip()
    if not 1 <= len(conversation_id) <= 256:
        raise ValueError("Invalid session_id")

    # Preserve the same derivation as your working deployment.
    key = json.dumps(
        [SESSION_GENERATION, sub, conversation_id],
        separators=(",", ":"),
    )
    return conversation_id, str(uuid.uuid5(uuid.NAMESPACE_URL, key))


def take_quota(sub):
    if QUOTA_LIMIT <= 0:
        return False

    day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    try:
        quota.update_item(
            Key={"pk": f"{sub}#{day}"},
            UpdateExpression="ADD #n :one",
            ConditionExpression="attribute_not_exists(#n) OR #n < :limit",
            ExpressionAttributeNames={"#n": "count"},
            ExpressionAttributeValues={":one": 1, ":limit": QUOTA_LIMIT},
        )
        return True
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return False
        raise


def get_status(task_id, sub):
    item = tasks.get_item(
        Key={"task_id": task_id}, ConsistentRead=True
    ).get("Item")

    if not item or item.get("sub") != sub:
        return response(404, {"error": "task not found"})

    reply = item.get("reply")
    if isinstance(reply, str):
        try:
            reply = json.loads(reply)
        except ValueError:
            pass

    return response(200, {
        "task_id": task_id,
        "status": item.get("status"),
        "reply": reply,
        "error": item.get("error"),
    })


def submit_chat(event, sub):
    try:
        body = parse_body(event)
        conversation_id, session_id = conversation_ids(body, sub)
    except (TypeError, ValueError):
        return response(400, {"error": "invalid JSON body or session_id"})

    op = str(body.get("op") or "chat").strip().lower()
    if op != "chat":
        return response(400, {
            "error": "Use /cases to register a case or /review/{case_id} to decide it."
        })

    message = body.get("message")
    if not isinstance(message, str) or not message.strip():
        return response(400, {"error": "message must be nonempty text"})
    message = message.strip()
    if len(message.encode("utf-8")) > 32000:
        return response(413, {"error": "message too long"})

    task_id = str(uuid.uuid4())
    now = int(time.time())

    try:
        if not take_quota(sub):
            return response(429, {"error": "quota exceeded"})

        tasks.put_item(Item={
            "task_id": task_id,
            "sub": sub,
            "op": "chat",
            "message": message,
            "conversation_id": conversation_id,
            "session_id": session_id,
            "status": "PENDING",
            "created_at": now,
            "expires_at": now + 86400,
        })
    except (ClientError, BotoCoreError) as exc:
        log.error("Cannot create task=%s type=%s", task_id, type(exc).__name__)
        return response(503, {"error": "task service unavailable"})

    job = {
        "task_id": task_id,
        "session_id": session_id,
        "sub": sub,
        "op": "chat",
        "message": message,
    }

    try:
        lambda_client.invoke(
            FunctionName=WORKER_FUNCTION,
            InvocationType="Event",
            Payload=json.dumps(job).encode("utf-8"),
        )
    except (ClientError, BotoCoreError) as exc:
        log.error("Worker dispatch failed task=%s type=%s", task_id, type(exc).__name__)
        try:
            tasks.update_item(
                Key={"task_id": task_id},
                UpdateExpression="SET #s = :failed, #e = :err",
                ConditionExpression="#s = :pending",
                ExpressionAttributeNames={"#s": "status", "#e": "error"},
                ExpressionAttributeValues={
                    ":pending": "PENDING",
                    ":failed": "FAILED",
                    ":err": "Worker dispatch failed.",
                },
            )
        except (ClientError, BotoCoreError):
            log.warning("Could not mark dispatch failure task=%s", task_id)
        return response(502, {"task_id": task_id, "error": "worker dispatch failed"})

    log.info("Queued task=%s runtime_session=%s", task_id, session_id)
    return response(202, {
        "task_id": task_id,
        "status": "PENDING",
        "session_id": conversation_id,
    })


def ingress_handler(event, context):
    ctx = event.get("requestContext") or {}
    method = (
        (ctx.get("http") or {}).get("method")
        or event.get("httpMethod")
        or ""
    ).upper()
    path = request_path(event)

    if method == "OPTIONS":
        return response(204, None)

    authorizer = ctx.get("authorizer") or {}
    claims = (
        (authorizer.get("jwt") or {}).get("claims")
        or authorizer.get("claims")
        or {}
    )
    if not isinstance(claims, dict):
        return response(401, {"error": "unauthorized"})

    sub = claims.get("sub")
    if not isinstance(sub, str) or not sub.strip():
        return response(401, {"error": "unauthorized"})

    reviewer = "SupportReviewers" in parse_groups(claims.get("cognito:groups"))

    # Human workflow: synchronous, authenticated, and not routed to an LLM.
    if path in {"/cases", "/review"} or path.startswith("/review/"):
        try:
            body = parse_body(event) if method == "POST" else {}
        except (ValueError, TypeError):
            return response(400, {"error": "invalid JSON body"})

        # Lazy import: a packaging problem with psycopg won't break /chat.
        try:
            from cases import case_route
        except ImportError as exc:
            log.error("Cannot import cases module: %s", exc)
            return response(503, {"error": "Case service is not configured."})

        code, result = case_route(method, path, body, sub, reviewer, tasks)
        return response(code, result)

    if path.startswith("/chat/status/"):
        if method != "GET":
            return response(405, {"error": "method not allowed"})
        task_id = path[len("/chat/status/"):]
        if not task_id or "/" in task_id:
            return response(400, {"error": "invalid task_id"})
        try:
            return get_status(task_id, sub)
        except (ClientError, BotoCoreError) as exc:
            log.error("Cannot read task=%s type=%s", task_id, type(exc).__name__)
            return response(503, {"error": "task service unavailable"})

    if path == "/chat":
        if method != "POST":
            return response(405, {"error": "method not allowed"})
        return submit_chat(event, sub)

    return response(404, {"error": "route not found"})
