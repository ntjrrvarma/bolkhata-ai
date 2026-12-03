"""Google ADK Tool Functions for BolKhata AI.

All 8 tool functions return structured dictionaries with clear status fields and
Hinglish-friendly summaries so the Gemini Live voice agent can respond crisply.
"""

from __future__ import annotations

import re
import urllib.parse
import uuid
from typing import Any

from app import config
from app.db import get_db, normalize_key, utc_now_iso


# ============================================================================
# 1. KHATA & LEDGER TOOLS
# ============================================================================


def get_customer_balance(customer_name: str) -> dict[str, Any]:
    """Fetch a customer's current khata (udhaar/credit) balance and recent transaction details.

    Args:
        customer_name: Name of the customer (e.g., "Ramesh", "Priya", "Suresh").

    Returns:
        A dict containing customer profile, current rupee balance, and recent transactions.
    """
    db = get_db()
    customer = db.find_customer(customer_name)
    if not customer:
        return {
            "status": "not_found",
            "customer_name": customer_name,
            "balance": 0.0,
            "message": f"No customer record found for '{customer_name}'.",
        }

    cust_id = customer["id"]
    all_tx = db.list_docs("transactions")
    cust_tx = sorted(
        [tx for tx in all_tx if tx.get("customer_id") == cust_id],
        key=lambda x: x.get("created_at", ""),
        reverse=True,
    )[:5]

    return {
        "status": "ok",
        "customer_id": cust_id,
        "customer_name": customer["name"],
        "phone": customer.get("phone", ""),
        "balance": float(customer.get("balance", 0.0)),
        "last_tx_at": customer.get("last_tx_at"),
        "recent_transactions": cust_tx,
        "message": (
            f"{customer['name']} has a current khata balance of ₹{float(customer.get('balance', 0.0)):.0f} due."
        ),
    }


def record_khata_entry(
    customer_name: str,
    amount: float,
    items: str,
    tx_type: str = "credit",
    confirmed_by_voice: bool = True,
) -> dict[str, Any]:
    """Record a new credit (udhaar) or payment (jama) entry in a customer's khata ledger.

    IMPORTANT GUARDRAIL: The agent MUST verbally confirm the customer name, items,
    and exact rupee amount with the user before calling this tool with `confirmed_by_voice=True`.

    Args:
        customer_name: Real customer's name (e.g., "Ramesh Kumar"). Do NOT use generic labels like "General Payment" or "Cash".
        amount: Positive rupee amount of the transaction (e.g., 450.0).
        items: Comma-separated description of items or payment note (e.g., "5kg Atta, 1L Oil").
        tx_type: Either "credit" (INCREASES balance: balance + amount) or "payment" (DECREASES balance: balance - amount).
        confirmed_by_voice: Must be True after explicit user confirmation ("haan", "yes", "theek hai", "aama", "sari").

    Returns:
        A dict with transaction ID, previous balance, updated balance, and confirmation status.
    """
    if not confirmed_by_voice:
        return {
            "status": "confirmation_required",
            "message": (
                "Guardrail blocked ledger write: Please ask the shopkeeper to verbally confirm "
                f"{customer_name}, items ({items}), and amount ₹{amount:.0f} before recording."
            ),
        }

    if amount <= 0:
        return {
            "status": "error",
            "message": "Transaction amount must be greater than zero.",
        }

    cleaned_name = customer_name.strip()
    blocked_generic_names = {
        "general",
        "general payment",
        "general account",
        "cash",
        "unknown",
        "customer",
        "someone",
        "payment",
    }
    if not cleaned_name or cleaned_name.lower() in blocked_generic_names:
        return {
            "status": "invalid_customer",
            "message": (
                f"Cannot record a customer ledger entry under generic name '{customer_name}'. "
                "If the sender is unknown, call `log_unassigned_payment` to hold it as a floating payment until the shopkeeper confirms who paid."
            ),
        }

    normalized_type = tx_type.strip().lower()
    if normalized_type in ("udhaar", "debit", "due", "credit", "kadan"):
        normalized_type = "credit"
    elif normalized_type in ("payment", "jama", "paid", "received", "varavu"):
        normalized_type = "payment"
    else:
        return {
            "status": "error",
            "message": f"Invalid tx_type '{tx_type}'. Use 'credit' (increases balance) or 'payment' (decreases balance).",
        }

    db = get_db()
    now = utc_now_iso()
    customer = db.find_customer(cleaned_name)

    if customer is None:
        if normalized_type == "payment":
            return {
                "status": "customer_not_found",
                "message": (
                    f"Customer '{cleaned_name}' does not exist in the ledger, so a payment cannot be applied. "
                    "Please verify the existing customer's name first."
                ),
            }
        cust_id = normalize_key(cleaned_name)
        customer = {
            "id": cust_id,
            "name": cleaned_name.title(),
            "phone": "+919800000000",
            "balance": 0.0,
            "language": "hinglish",
            "last_tx_at": now,
        }
    else:
        cust_id = customer["id"]

    previous_balance = float(customer.get("balance", 0.0))
    delta = float(amount) if normalized_type == "credit" else -float(amount)
    new_balance = round(previous_balance + delta, 2)

    customer["balance"] = new_balance
    customer["last_tx_at"] = now
    db.set_doc("customers", cust_id, customer)

    tx_id = f"tx_{uuid.uuid4().hex[:8]}"
    tx_record = {
        "id": tx_id,
        "customer_id": cust_id,
        "customer_name": customer["name"],
        "amount": round(float(amount), 2),
        "tx_type": normalized_type,
        "items": items.strip(),
        "previous_balance": previous_balance,
        "new_balance": new_balance,
        "confirmed_by_voice": True,
        "created_at": now,
    }
    db.set_doc("transactions", tx_id, tx_record)

    action_label = "credit (udhaar)" if normalized_type == "credit" else "payment (jama)"
    return {
        "status": "recorded",
        "transaction": tx_record,
        "previous_balance": previous_balance,
        "new_balance": new_balance,
        "message": (
            f"Recorded ₹{amount:.0f} {action_label} for {customer['name']} ({items}). "
            f"New balance: ₹{new_balance:.0f}."
        ),
    }


def adjust_customer_balance(
    customer_name: str,
    target_balance: float = 0.0,
    reason: str = "Manual ledger correction",
    confirmed_by_voice: bool = True,
) -> dict[str, Any]:
    """Set a customer's khata balance directly to an exact `target_balance` (e.g., 0 to clear/close an account or fix an error).

    Use this tool whenever the shopkeeper asks to zero out, close, reset, or directly correct a customer's balance,
    instead of guessing whether to add or subtract with `record_khata_entry`.

    Args:
        customer_name: Name of the existing customer whose balance should be corrected.
        target_balance: Exact new rupee balance to set (default 0.0). Must be >= 0.
        reason: Short explanation of the correction (e.g., "Cleared accidental entry").
        confirmed_by_voice: Must be True after shopkeeper confirmation.

    Returns:
        A dict with previous balance, exact new balance, and confirmation status.
    """
    if not confirmed_by_voice:
        return {
            "status": "confirmation_required",
            "message": (
                f"Please confirm setting {customer_name}'s balance to ₹{target_balance:.0f} ({reason})."
            ),
        }

    if target_balance < 0:
        return {
            "status": "error",
            "message": "Target balance cannot be negative. Use 0 to settle/close an account.",
        }

    db = get_db()
    customer = db.find_customer(customer_name)
    if not customer:
        return {
            "status": "not_found",
            "message": f"No customer found matching '{customer_name}'.",
        }

    now = utc_now_iso()
    prev_bal = float(customer.get("balance", 0.0))
    new_bal = round(float(target_balance), 2)
    customer["balance"] = new_bal
    customer["last_tx_at"] = now
    db.set_doc("customers", customer["id"], customer)

    return {
        "status": "adjusted",
        "customer_id": customer["id"],
        "customer_name": customer["name"],
        "previous_balance": prev_bal,
        "new_balance": new_bal,
        "reason": reason,
        "message": (
            f"Corrected {customer['name']}'s khata balance from ₹{prev_bal:.0f} to ₹{new_bal:.0f} ({reason})."
        ),
    }


def log_unassigned_payment(
    amount: float,
    note: str = "Floating cash/UPI received (sender pending)",
    confirmed_by_voice: bool = True,
) -> dict[str, Any]:
    """Record a received payment as a dated 'floating' (unassigned) cash-in entry until the shopkeeper confirms who paid.

    This keeps the received money logged with a timestamp WITHOUT creating a fake negative customer balance.
    Later, call `assign_floating_payment(customer_name, amount)` to apply it to the real customer's khata balance.

    Args:
        amount: Positive rupee amount received (e.g., 100.0).
        note: Short description (e.g., "UPI ping received", "Cash counter drop").
        confirmed_by_voice: Must be True after shopkeeper confirmation.

    Returns:
        A dict with floating payment ID, timestamp, and current total floating pool amount.
    """
    if not confirmed_by_voice:
        return {
            "status": "confirmation_required",
            "message": f"Please confirm holding ₹{amount:.0f} ({note}) as a floating payment until you confirm who paid.",
        }

    if amount <= 0:
        return {"status": "error", "message": "Floating payment amount must be greater than zero."}

    db = get_db()
    now = utc_now_iso()
    tx_id = f"flt_{uuid.uuid4().hex[:8]}"
    tx_record = {
        "id": tx_id,
        "customer_id": "unassigned_float",
        "customer_name": "Floating Cash-In (Unassigned)",
        "amount": round(float(amount), 2),
        "tx_type": "unassigned_payment",
        "status": "unassigned",
        "items": note.strip() or "Floating payment received",
        "confirmed_by_voice": True,
        "created_at": now,
        "assigned_to": None,
        "assigned_at": None,
    }
    db.set_doc("transactions", tx_id, tx_record)

    all_tx = db.list_docs("transactions")
    floating_total = sum(
        float(t.get("amount", 0.0))
        for t in all_tx
        if t.get("tx_type") == "unassigned_payment" and t.get("status") == "unassigned"
    )

    return {
        "status": "floating_logged",
        "payment_id": tx_id,
        "payment": tx_record,
        "total_floating_amount": round(floating_total, 2),
        "message": (
            f"Logged ₹{amount:.0f} as a dated floating payment ({tx_id}). "
            f"Total unassigned floating pool is now ₹{floating_total:.0f}."
        ),
    }


def assign_floating_payment(
    customer_name: str,
    amount: float = 0.0,
    payment_id: str = "",
) -> dict[str, Any]:
    """Assign a previously logged floating (unassigned) payment to a real customer and deduct it from their khata balance.

    Args:
        customer_name: Real customer who made the payment (e.g., "Ramesh Kumar").
        amount: Optional rupee amount to match a specific floating payment (if 0, assigns the most recent unassigned floating payment).
        payment_id: Optional exact floating payment ID (e.g., "flt_1234abcd").

    Returns:
        A dict confirming the floating payment was cleared and applied to the customer's khata balance.
    """
    db = get_db()
    customer = db.find_customer(customer_name)
    if not customer:
        return {
            "status": "customer_not_found",
            "message": f"No customer found matching '{customer_name}'. Please verify the customer's name.",
        }

    all_tx = db.list_docs("transactions")
    floating = [
        t
        for t in all_tx
        if t.get("tx_type") == "unassigned_payment" and t.get("status") == "unassigned"
    ]
    floating.sort(key=lambda x: x.get("created_at", ""), reverse=True)

    target_float = None
    if payment_id:
        target_float = next((t for t in floating if t.get("id") == payment_id), None)
    if target_float is None and amount > 0:
        target_float = next(
            (t for t in floating if abs(float(t.get("amount", 0.0)) - float(amount)) < 0.01),
            None,
        )
    if target_float is None and floating:
        target_float = floating[0]

    if target_float is None:
        return {
            "status": "no_floating_payment",
            "message": "There are no unassigned floating payments pending right now.",
        }

    now = utc_now_iso()
    applied_amount = float(target_float.get("amount", 0.0))

    # 1. Mark the floating payment as assigned (clears it from the floating pool cleanly!)
    target_float["status"] = "assigned"
    target_float["assigned_to"] = customer["name"]
    target_float["assigned_customer_id"] = customer["id"]
    target_float["assigned_at"] = now
    db.set_doc("transactions", target_float["id"], target_float)

    # 2. Apply payment to the real customer's khata ledger
    ledger_res = record_khata_entry(
        customer_name=customer["name"],
        amount=applied_amount,
        items=f"Assigned from floating payment ({target_float['id']})",
        tx_type="payment",
        confirmed_by_voice=True,
    )

    remaining_floating = sum(
        float(t.get("amount", 0.0))
        for t in db.list_docs("transactions")
        if t.get("tx_type") == "unassigned_payment" and t.get("status") == "unassigned"
    )

    return {
        "status": "assigned",
        "payment_id": target_float["id"],
        "customer_name": customer["name"],
        "applied_amount": applied_amount,
        "new_customer_balance": ledger_res.get("new_balance", 0.0),
        "remaining_floating_amount": round(remaining_floating, 2),
        "message": (
            f"Assigned ₹{applied_amount:.0f} floating payment to {customer['name']}. "
            f"{customer['name']}'s new balance is ₹{ledger_res.get('new_balance', 0.0):.0f}, "
            f"and floating pool is now ₹{remaining_floating:.0f}."
        ),
    }


def calculate_bill_draft(
    items_description: str,
    customer_name: str = "",
) -> dict[str, Any]:
    """Calculate an itemized kirana bill from spoken items & quantities (kg, bags, packets, pouches, liters)
    using live store inventory prices, and trigger the live Bill Pop-Up card in the UI.

    Use this tool whenever the shopkeeper lists items/weights/quantities and asks to calculate the price or bill
    (e.g., "2 kg Basmati Rice, 1 Cooking Oil, 1 Atta"). After calling this tool, read the total out loud and ask
    which customer to assign the bill to (if `customer_name` is empty).

    Args:
        items_description: Comma-separated or natural list of quantities and item names
            (e.g., "2 kg Basmati Rice, 1 pouch Cooking Oil, 1 Aashirvaad Atta").
        customer_name: Optional customer name if already mentioned; leave empty to ask the shopkeeper who to assign it to.

    Returns:
        A dict with itemized line items, unit prices, grand_total, stock availability, and available customer names.
    """
    db = get_db()
    inventory = db.list_docs("inventory")
    customers = sorted(
        db.list_docs("customers"),
        key=lambda c: c.get("name", ""),
    )

    # Split natural spoken phrases like "2 kg rice, 1 oil and 3 milk"
    raw_chunks = re.split(r",|\band\b|\+|&|;", items_description, flags=re.IGNORECASE)
    unit_words = (
        r"(?:kgs?|kilos?|kilograms?|gms?|grams?|g|liters?|litres?|l|"
        r"packets?|packs?|pouches?|pouch|bags?|bottles?|units?|pcs?|pieces?)"
    )
    qty_pattern = re.compile(
        rf"^\s*(\d+(?:\.\d+)?)\s*(?:x\s*)?(?:({unit_words})\s+(?:of\s+)?)?(.+?)\s*$",
        re.IGNORECASE,
    )
    trailing_qty_pattern = re.compile(
        rf"^\s*(.+?)\s+(\d+(?:\.\d+)?)\s*({unit_words})?\s*$",
        re.IGNORECASE,
    )

    def _match_inventory(query: str) -> dict[str, Any] | None:
        direct = db.find_inventory_item(query)
        if direct:
            return direct
        q_tokens = [t for t in re.findall(r"[a-z0-9]+", query.lower()) if len(t) >= 2]
        best_item = None
        best_score = 0
        for inv in inventory:
            inv_tokens = set(re.findall(r"[a-z0-9]+", inv.get("item_name", "").lower()))
            score = sum(1 for t in q_tokens if any(t in it or it in t for it in inv_tokens))
            if score > best_score:
                best_score = score
                best_item = inv
        return best_item if best_score > 0 else None

    line_items: list[dict[str, Any]] = []
    unmatched_items: list[str] = []
    grand_total = 0.0

    for chunk in raw_chunks:
        part = chunk.strip()
        if not part:
            continue

        qty = 1.0
        spoken_unit = ""
        item_query = part

        m_lead = qty_pattern.match(part)
        m_trail = trailing_qty_pattern.match(part)
        if m_lead:
            qty = float(m_lead.group(1))
            spoken_unit = (m_lead.group(2) or "").strip()
            item_query = m_lead.group(3).strip()
        elif m_trail:
            item_query = m_trail.group(1).strip()
            qty = float(m_trail.group(2))
            spoken_unit = (m_trail.group(3) or "").strip()

        # Convert grams to kg if inventory item is priced per kg
        matched = _match_inventory(item_query)
        if matched:
            inv_unit = str(matched.get("unit", "units"))
            effective_qty = qty
            if spoken_unit.lower() in ("g", "gm", "gms", "gram", "grams") and inv_unit.lower() == "kg":
                effective_qty = round(qty / 1000.0, 3)

            unit_price = float(matched.get("price_per_unit", 0.0))
            line_total = round(effective_qty * unit_price, 2)
            grand_total += line_total
            line_items.append(
                {
                    "item_id": matched["id"],
                    "item_name": matched["item_name"],
                    "quantity": effective_qty,
                    "unit": inv_unit,
                    "unit_price": unit_price,
                    "line_total": line_total,
                    "stock_available": float(matched.get("quantity", 0.0)),
                    "matched": True,
                }
            )
        else:
            unmatched_items.append(part)

    grand_total = round(grand_total, 2)
    items_summary = ", ".join(
        f"{li['quantity']:g} {li['unit']} {li['item_name']}" for li in line_items
    )
    customer_options = [c.get("name", "") for c in customers if c.get("name")]

    if not line_items:
        return {
            "status": "no_items_matched",
            "unmatched_items": unmatched_items,
            "available_inventory": [i.get("item_name") for i in inventory],
            "message": (
                f"Could not match '{items_description}' to store inventory items. "
                "Please confirm the item names from store stock."
            ),
        }

    prompt_suffix = (
        f"Should I assign this ₹{grand_total:.0f} bill to {customer_name}?"
        if customer_name.strip()
        else f"Total is ₹{grand_total:.0f}. Ask the shopkeeper which customer to assign this bill to (or if it is a cash sale)."
    )

    return {
        "status": "draft_ready",
        "customer_name": customer_name.strip(),
        "line_items": line_items,
        "unmatched_items": unmatched_items,
        "grand_total": grand_total,
        "items_summary": items_summary,
        "available_customers": customer_options,
        "message": f"Bill draft calculated ({len(line_items)} items): {items_summary}. {prompt_suffix}",
    }


def get_daily_summary() -> dict[str, Any]:
    """Calculate overall store khata ledger metrics, recent transactions, and customer balances.

    Returns:
        A dict with total credit (udhaar), total payment (jama), total outstanding across all customers,
        all customer balances, and the 5 most recent transactions (with customer names and amounts).
    """
    db = get_db()
    transactions = sorted(
        db.list_docs("transactions"),
        key=lambda x: x.get("created_at", ""),
        reverse=True,
    )
    customers = sorted(
        db.list_docs("customers"),
        key=lambda c: float(c.get("balance", 0.0)),
        reverse=True,
    )
    reminders = db.list_docs("reminders")

    total_credit = sum(
        float(tx.get("amount", 0.0))
        for tx in transactions
        if tx.get("tx_type") == "credit"
    )
    total_payment = sum(
        float(tx.get("amount", 0.0))
        for tx in transactions
        if tx.get("tx_type") == "payment"
    )
    floating_payments = [
        tx
        for tx in transactions
        if tx.get("tx_type") == "unassigned_payment" and tx.get("status") == "unassigned"
    ]
    total_floating = sum(float(tx.get("amount", 0.0)) for tx in floating_payments)
    total_outstanding = sum(
        max(0.0, float(c.get("balance", 0.0))) for c in customers
    )
    paid_reminders = [r for r in reminders if r.get("status") == "paid"]
    recovered_via_reminders = sum(float(r.get("amount", 0.0)) for r in paid_reminders)

    recent_tx_brief = [
        {
            "customer_name": tx.get("customer_name"),
            "amount": float(tx.get("amount", 0.0)),
            "tx_type": tx.get("tx_type"),
            "items": tx.get("items"),
            "created_at": tx.get("created_at"),
        }
        for tx in transactions[:5]
    ]
    customer_balances = [
        {"name": c.get("name"), "balance": float(c.get("balance", 0.0))}
        for c in customers
    ]

    return {
        "status": "ok",
        "total_credit_given": round(total_credit, 2),
        "total_payments_collected": round(total_payment, 2),
        "total_floating_unassigned": round(total_floating, 2),
        "floating_payments_count": len(floating_payments),
        "total_outstanding_dues": round(total_outstanding, 2),
        "transaction_count": len(transactions),
        "customer_count": len(customers),
        "reminders_sent": len(reminders),
        "reminders_paid": len(paid_reminders),
        "recovered_via_reminders": round(recovered_via_reminders, 2),
        "customer_balances": customer_balances,
        "recent_transactions": recent_tx_brief,
        "message": (
            f"Total credit given: ₹{total_credit:.0f}, payments collected: ₹{total_payment:.0f}, "
            f"net outstanding dues: ₹{total_outstanding:.0f}."
        ),
    }


# ============================================================================
# 2. INVENTORY & REORDER TOOLS
# ============================================================================


def update_stock(item_name: str, delta: float) -> dict[str, Any]:
    """Increment or decrement the stock quantity of a kirana inventory item.

    Args:
        item_name: Name of the item (e.g., "Atta", "Basmati Rice", "Cooking Oil", "Toor Dal").
        delta: Positive number to add stock (restock) or negative number to deduct stock (sale).

    Returns:
        A dict with previous quantity, new quantity, reorder threshold, and low-stock alert flag.
    """
    db = get_db()
    now = utc_now_iso()
    item = db.find_inventory_item(item_name)

    if item is None:
        item_id = normalize_key(item_name)
        item = {
            "id": item_id,
            "item_name": item_name.strip().title(),
            "unit": "units",
            "quantity": 0.0,
            "reorder_level": 5.0,
            "price_per_unit": 50.0,
            "updated_at": now,
        }
    else:
        item_id = item["id"]

    prev_qty = float(item.get("quantity", 0.0))
    new_qty = round(max(0.0, prev_qty + float(delta)), 2)
    reorder_level = float(item.get("reorder_level", 5.0))
    is_low_stock = new_qty <= reorder_level

    item["quantity"] = new_qty
    item["updated_at"] = now
    db.set_doc("inventory", item_id, item)

    return {
        "status": "updated",
        "item_id": item_id,
        "item_name": item["item_name"],
        "unit": item.get("unit", "units"),
        "previous_quantity": prev_qty,
        "new_quantity": new_qty,
        "reorder_level": reorder_level,
        "is_low_stock": is_low_stock,
        "message": (
            f"Updated {item['item_name']} stock to {new_qty:g} {item.get('unit', 'units')}."
            + (" (Low stock alert!)" if is_low_stock else "")
        ),
    }


def get_low_stock_items() -> dict[str, Any]:
    """List all kirana inventory items at or below their reorder level, including unit prices and estimated restock cost.

    Returns:
        A dict with low-stock items, suggested reorder quantities, unit prices, and total estimated restock budget needed.
    """
    db = get_db()
    all_items = db.list_docs("inventory")
    low_items: list[dict[str, Any]] = []
    total_reorder_cost = 0.0

    for item in all_items:
        qty = float(item.get("quantity", 0.0))
        reorder = float(item.get("reorder_level", 0.0))
        if qty <= reorder:
            price = float(item.get("price_per_unit", 0.0))
            shortfall = max(1.0, round(reorder - qty, 2))
            est_cost = round(shortfall * price, 2)
            total_reorder_cost += est_cost
            low_items.append(
                {
                    **item,
                    "suggested_reorder_qty": shortfall,
                    "estimated_reorder_cost": est_cost,
                }
            )

    low_items.sort(key=lambda x: float(x.get("quantity", 0.0)))

    names_summary = ", ".join(
        f"{i['item_name']} ({i['quantity']:g} {i.get('unit', '')}, ₹{float(i.get('price_per_unit', 0)):.0f}/unit)"
        for i in low_items
    )
    return {
        "status": "ok",
        "low_stock_count": len(low_items),
        "total_estimated_reorder_cost": round(total_reorder_cost, 2),
        "items": low_items,
        "message": (
            f"{len(low_items)} items are low on stock: {names_summary}. "
            f"Estimated cost to reach reorder levels: ₹{total_reorder_cost:.0f}."
            if low_items
            else "All items are stocked above their reorder threshold."
        ),
    }


def get_all_inventory() -> dict[str, Any]:
    """List all kirana inventory items in the store along with their current quantities and reorder status.

    Returns:
        A dict with the total item count and list of all store inventory items.
    """
    db = get_db()
    all_items = sorted(
        db.list_docs("inventory"),
        key=lambda x: x.get("item_name", ""),
    )
    summary = ", ".join(
        f"{i['item_name']} ({i['quantity']:g} {i.get('unit', '')})" for i in all_items
    )
    return {
        "status": "ok",
        "item_count": len(all_items),
        "items": all_items,
        "message": f"Store inventory ({len(all_items)} items): {summary}.",
    }


# ============================================================================
# 3. COLLECTIONS & RECOVERY TOOLS
# ============================================================================


def list_overdue_customers(min_amount: float = 1000.0) -> dict[str, Any]:
    """List customers with outstanding khata dues greater than or equal to `min_amount`.

    Args:
        min_amount: Minimum rupee balance threshold to filter overdue customers (default 1000.0).

    Returns:
        A dict with total overdue amount and sorted list of overdue customers.
    """
    db = get_db()
    customers = db.list_docs("customers")
    overdue = [
        c for c in customers if float(c.get("balance", 0.0)) >= float(min_amount)
    ]
    overdue.sort(key=lambda x: float(x.get("balance", 0.0)), reverse=True)

    total_overdue = sum(float(c.get("balance", 0.0)) for c in overdue)
    summary = ", ".join(
        f"{c['name']} (₹{float(c['balance']):.0f})" for c in overdue
    )
    return {
        "status": "ok",
        "min_amount": float(min_amount),
        "overdue_count": len(overdue),
        "total_overdue_amount": round(total_overdue, 2),
        "customers": overdue,
        "message": (
            f"{len(overdue)} overdue customers above ₹{min_amount:.0f}: {summary}."
            if overdue
            else f"No customers have overdue balances above ₹{min_amount:.0f}."
        ),
    }


def _build_reminder_text(customer_name: str, amount: float, language: str) -> str:
    lang = language.strip().lower()
    store = config.STORE_NAME
    upi = config.STORE_UPI_ID

    if lang == "tamil":
        return (
            f"வணக்கம் {customer_name} அவர்களே, {store} கடையில் உங்கள் கணக்கில் ₹{amount:.0f} பாக்கி உள்ளது. "
            f"தயவுசெய்து UPI ({upi}) வழியாக அல்லது கடையில் செலுத்தவும். நன்றி!"
        )
    if lang == "tanglish":
        return (
            f"Vanakkam {customer_name} avargale, {store} kadai la unga khata balance ₹{amount:.0f} baaki irukku. "
            f"Please UPI ({upi}) vazhiya illa kadai la pay pannidunga. Nandri!"
        )
    if lang == "hindi":
        return (
            f"नमस्ते {customer_name} जी, {store} में आपका ₹{amount:.0f} का खाता बकाया है। "
            f"कृपया UPI ({upi}) या दुकान पर भुगतान करें। धन्यवाद!"
        )
    if lang == "telugu":
        return (
            f"నమస్కారం {customer_name} గారు, {store} లో మీ ఖాతా బ్యాలెన్స్ ₹{amount:.0f} బాకీ ఉంది. "
            f"దయచేసి UPI ({upi}) ద్వారా చెల్లించండి. ధన్యవాదాలు!"
        )
    if lang == "kannada":
        return (
            f"ನಮಸ್ಕಾರ {customer_name} ಅವರೇ, {store} ನಲ್ಲಿ ನಿಮ್ಮ ಖಾತೆ ಬಾಕಿ ₹{amount:.0f} ಇದೆ. "
            f"ದಯವಿಟ್ಟು UPI ({upi}) ಮೂಲಕ ಪಾವತಿಸಿ. ಧನ್ಯವಾದಗಳು!"
        )
    if lang == "malayalam":
        return (
            f"നമസ്കാരം {customer_name}, {store}-ൽ നിങ്ങളുടെ ₹{amount:.0f} ബാക്കി ഉണ്ട്. "
            f"ദയവായി UPI ({upi}) വഴി അടയ്ക്കുക. നന്ദി!"
        )
    if lang == "marathi":
        return (
            f"नमस्कार {customer_name} जी, {store} मध्ये तुमचे ₹{amount:.0f} खाते बाकी आहे. "
            f"कृपया UPI ({upi}) द्वारे पेमेंट करा. धन्यवाद!"
        )
    if lang == "english":
        return (
            f"Hello {customer_name}, your khata balance of ₹{amount:.0f} is due at {store}. "
            f"Please pay via UPI ({upi}) or at the counter. Thank you!"
        )
    return (
        f"Namaste {customer_name} ji, {store} par aapka ₹{amount:.0f} ka khata balance baki hai. "
        f"Kripya UPI ({upi}) se payment kar dein. Dhanyavaad!"
    )


def send_payment_reminder(
    customer_name: str, language: str = "hinglish"
) -> dict[str, Any]:
    """Send a polite WhatsApp payment reminder to a customer and record it in the `reminders` collection.

    Uses Twilio WhatsApp Sandbox if TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are configured;
    otherwise generates an instant WhatsApp Click-to-Chat URL (`https://wa.me/...`).

    Args:
        customer_name: Name of the customer to remind.
        language: Language of the reminder message ("tamil", "tanglish", "hinglish", "hindi",
            "english", "telugu", "kannada", "malayalam", or "marathi").

    Returns:
        A dict containing reminder_id, message text, delivery channel, WhatsApp link, and status.
    """
    db = get_db()
    customer = db.find_customer(customer_name)
    if not customer:
        return {
            "status": "not_found",
            "message": f"Customer '{customer_name}' not found.",
        }

    balance = float(customer.get("balance", 0.0))
    if balance <= 0:
        return {
            "status": "no_dues",
            "customer_name": customer["name"],
            "balance": balance,
            "message": f"{customer['name']} ka koi udhaar baki nahi hai (balance ₹{balance:.0f}).",
        }

    phone = customer.get("phone", "+919800000000")
    digits_only = "".join(ch for ch in phone if ch.isdigit())
    message_body = _build_reminder_text(customer["name"], balance, language)
    encoded_msg = urllib.parse.quote(message_body)
    whatsapp_url = f"https://wa.me/{digits_only}?text={encoded_msg}"

    channel = "whatsapp_click_to_chat"
    twilio_sid: str | None = None

    if config.TWILIO_ACCOUNT_SID and config.TWILIO_AUTH_TOKEN:
        try:
            from twilio.rest import Client

            client = Client(config.TWILIO_ACCOUNT_SID, config.TWILIO_AUTH_TOKEN)
            msg = client.messages.create(
                from_=config.TWILIO_WHATSAPP_FROM,
                to=f"whatsapp:+{digits_only}",
                body=message_body,
            )
            channel = "twilio_whatsapp"
            twilio_sid = msg.sid
        except Exception as exc:  # Fallback cleanly to Click-to-Chat URL
            channel = f"whatsapp_click_to_chat (twilio_fallback: {type(exc).__name__})"

    reminder_id = f"rem_{uuid.uuid4().hex[:8]}"
    now = utc_now_iso()
    reminder_doc = {
        "id": reminder_id,
        "customer_id": customer["id"],
        "customer_name": customer["name"],
        "phone": phone,
        "amount": round(balance, 2),
        "language": language.strip().lower(),
        "message": message_body,
        "channel": channel,
        "twilio_sid": twilio_sid,
        "whatsapp_url": whatsapp_url,
        "status": "sent",
        "sent_at": now,
        "paid_at": None,
    }
    db.set_doc("reminders", reminder_id, reminder_doc)

    return {
        "status": "sent",
        "reminder_id": reminder_id,
        "reminder": reminder_doc,
        "whatsapp_url": whatsapp_url,
        "message": (
            f"Sent ₹{balance:.0f} WhatsApp payment reminder to {customer['name']} ({language})."
        ),
    }


def mark_reminder_paid(reminder_id: str) -> dict[str, Any]:
    """Mark a previously sent payment reminder as paid and settle the amount in the customer's khata ledger.

    Args:
        reminder_id: Unique ID of the reminder (e.g., "rem_001") or customer name to match latest sent reminder.

    Returns:
        A dict with updated reminder status, customer's new balance, and updated recovery metrics.
    """
    db = get_db()
    reminder = db.get_doc("reminders", reminder_id)

    # Also allow matching by customer name if the shopkeeper says "mark Suresh's reminder paid"
    if reminder is None:
        all_reminders = db.list_docs("reminders")
        target = reminder_id.strip().lower()
        matching = [
            r
            for r in all_reminders
            if r.get("status") == "sent"
            and (
                r.get("id", "").lower() == target
                or target in r.get("customer_name", "").lower()
            )
        ]
        if matching:
            matching.sort(key=lambda x: x.get("sent_at", ""), reverse=True)
            reminder = matching[0]

    if reminder is None:
        return {
            "status": "not_found",
            "reminder_id": reminder_id,
            "message": f"No sent reminder found matching '{reminder_id}'.",
        }

    if reminder.get("status") == "paid":
        return {
            "status": "already_paid",
            "reminder_id": reminder["id"],
            "message": f"Reminder {reminder['id']} for {reminder['customer_name']} is already marked paid.",
        }

    now = utc_now_iso()
    amount = float(reminder.get("amount", 0.0))
    customer_name = reminder.get("customer_name", "")

    reminder["status"] = "paid"
    reminder["paid_at"] = now
    db.set_doc("reminders", reminder["id"], reminder)

    # Settle corresponding payment in customer's ledger
    ledger_result = record_khata_entry(
        customer_name=customer_name,
        amount=amount,
        items=f"WhatsApp Reminder Settlement ({reminder['id']})",
        tx_type="payment",
        confirmed_by_voice=True,
    )

    all_reminders = db.list_docs("reminders")
    paid_count = sum(1 for r in all_reminders if r.get("status") == "paid")
    total_recovered = sum(
        float(r.get("amount", 0.0))
        for r in all_reminders
        if r.get("status") == "paid"
    )

    return {
        "status": "paid",
        "reminder_id": reminder["id"],
        "customer_name": customer_name,
        "settled_amount": amount,
        "new_customer_balance": ledger_result.get("new_balance", 0.0),
        "recovery_metrics": {
            "total_reminders": len(all_reminders),
            "paid_reminders": paid_count,
            "total_recovered_rupees": round(total_recovered, 2),
        },
        "message": (
            f"Marked {customer_name}'s ₹{amount:.0f} reminder as paid and updated khata balance."
        ),
    }
