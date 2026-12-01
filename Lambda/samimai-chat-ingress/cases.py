# cases.py
import json
import logging
import os
from uuid import UUID, uuid4

import boto3
import psycopg
from psycopg.rows import dict_row

log = logging.getLogger(__name__)

# Secret JSON format:
# {"host":"...", "port":20371, "dbname":"defaultdb",
#  "username":"shop_cases_app", "password":"..."}
SECRET_ID = os.environ.get("CASES_DB_SECRET_ID", "").strip()
secrets = boto3.client("secretsmanager")


def db_connect():
    if not SECRET_ID:
        raise RuntimeError("CASES_DB_SECRET_ID is not configured")

    secret = json.loads(
        secrets.get_secret_value(SecretId=SECRET_ID)["SecretString"]
    )
    return psycopg.connect(
        host=secret["host"],
        port=int(secret.get("port", 5432)),
        dbname=secret.get("dbname", "defaultdb"),
        user=secret["username"],
        password=secret["password"],
        sslmode="require",
        connect_timeout=4,
        options="-c statement_timeout=5000",
        row_factory=dict_row,
    )


def json_row(row):
    # ingress.response() uses json.dumps, so convert Postgres timestamps.
    row = dict(row)
    for field in ("created_at", "decided_at"):
        if row.get(field) is not None:
            row[field] = row[field].isoformat()
    return row


def parse_uuid(value):
    try:
        return str(UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        return None


def register_case(body, sub, tasks):
    task_id = parse_uuid(body.get("task_id"))
    order_ref = body.get("order_ref", "")

    if not task_id:
        return 400, {"error": "A valid chat task_id is required."}
    if not isinstance(order_ref, str) or len(order_ref.strip()) > 100:
        return 400, {"error": "order_ref must be text up to 100 characters."}
    order_ref = order_ref.strip() or None

    # Authoritative source: the completed chat task created by ingress.
    task = tasks.get_item(
        Key={"task_id": task_id}, ConsistentRead=True
    ).get("Item")

    if not task or task.get("sub") != sub:
        return 404, {"error": "Chat task not found."}
    if task.get("status") != "COMPLETE" or task.get("op") != "chat":
        return 409, {"error": "Select a completed chat message."}

    message = task.get("message")
    if not isinstance(message, str) or not message.strip():
        return 400, {"error": "The selected task has no issue description."}

    with db_connect() as conn:
        row = conn.execute(
            """
            INSERT INTO public.shop_cases
                (case_id, shopper_sub, status, message, thread_id,
                 source_task_id, order_ref)
            VALUES (%s, %s, 'pending', %s, %s, %s, %s)
            ON CONFLICT (source_task_id) DO NOTHING
            RETURNING case_id, order_ref, status, created_at
            """,
            (
                str(uuid4()), sub, message.strip(), task.get("session_id"),
                task_id, order_ref,
            ),
        ).fetchone()

        if row is not None:
            return 201, {"case": json_row(row), "created": True}

        # Duplicate click or HTTP retry: return the original case ID.
        row = conn.execute(
            """
            SELECT case_id, order_ref, status, created_at
            FROM public.shop_cases
            WHERE source_task_id = %s AND shopper_sub = %s
            """,
            (task_id, sub),
        ).fetchone()
        if row is None:
            return 409, {"error": "Cannot register this task."}
        return 200, {"case": json_row(row), "created": False}


def my_cases(sub):
    with db_connect() as conn:
        rows = conn.execute(
            """
            SELECT case_id, order_ref, status, message,
                   created_at, decided_at, decision_reason
            FROM public.shop_cases
            WHERE shopper_sub = %s
            ORDER BY created_at DESC NULLS LAST, case_id
            LIMIT 100
            """,
            (sub,),
        ).fetchall()
    return 200, {"cases": [json_row(row) for row in rows]}


def review_queue():
    with db_connect() as conn:
        rows = conn.execute(
            """
            SELECT case_id, order_ref, message, created_at, status
            FROM public.shop_cases
            WHERE status = 'pending'
            ORDER BY created_at ASC NULLS LAST, case_id
            LIMIT 100
            """
        ).fetchall()
    return 200, {"cases": [json_row(row) for row in rows]}


def decide_case(case_id, body, reviewer_sub):
    decision = body.get("decision")
    reason = body.get("reason")
    if not isinstance(decision, str):
        return 400, {"error": "decision must be approved or rejected."}
    decision = decision.strip().lower()
    if decision not in {"approved", "rejected"}:
        return 400, {"error": "decision must be approved or rejected."}
    if not isinstance(reason, str) or not 1 <= len(reason.strip()) <= 1000:
        return 400, {"error": "A customer-visible reason of 1–1000 characters is required."}

    with db_connect() as conn:
        row = conn.execute(
            """
            UPDATE public.shop_cases
            SET status = %s, decision_reason = %s, reviewer_sub = %s,
                decided_at = now()
            WHERE case_id = %s
              AND status = 'pending'
              AND shopper_sub <> %s
            RETURNING case_id, order_ref, status, decision_reason, decided_at
            """,
            (decision, reason.strip(), reviewer_sub, case_id, reviewer_sub),
        ).fetchone()

        if row:
            return 200, {"case": json_row(row)}

        existing = conn.execute(
            "SELECT shopper_sub, status FROM public.shop_cases WHERE case_id = %s",
            (case_id,),
        ).fetchone()
        if not existing:
            return 404, {"error": "Case not found."}
        if existing["shopper_sub"] == reviewer_sub:
            return 403, {"error": "You cannot decide your own case."}
        return 409, {"error": "This case is no longer pending."}


def case_route(method, path, body, sub, reviewer, tasks):
    """Returns (HTTP status, body). Call only after Cognito authentication."""
    try:
        if path == "/cases" and method == "GET":
            return my_cases(sub)
        if path == "/cases" and method == "POST":
            return register_case(body, sub, tasks)

        if path == "/review" or path.startswith("/review/"):
            if not reviewer:
                return 403, {"error": "SupportReviewers access required."}
            if path == "/review" and method == "GET":
                return review_queue()
            if path.startswith("/review/") and method == "POST":
                case_id = path.removeprefix("/review/").strip()
                if not case_id or "/" in case_id or len(case_id) > 256:
                    return 400, {"error": "Invalid case ID."}
                return decide_case(case_id, body, sub)

        return 405, {"error": "Method not allowed."}

    except Exception as exc:
        # Do not include customer messages or DB secrets in logs/responses.
        log.error("Case API failure: method=%s type=%s", method, type(exc).__name__)
        return 503, {"error": "The case service is temporarily unavailable."}
