"""Read the fictional bank document independently of Easy Wind."""
import csv
import io
import json
import sys
from datetime import date, timedelta
from decimal import Decimal

document = json.load(sys.stdin)
period = document["completedStatement"]
advice = document["priorBalanceAdvice"]
assert document["currency"] == "USD"
assert date.fromisoformat(advice["asOf"]) == date.fromisoformat(period["firstDay"]) - timedelta(days=1)


def cents(amount):
    minor = amount * 100
    assert minor.is_finite() and minor == minor.to_integral_value()
    return str(int(minor))


def signed_amount(row):
    assert ("credit" in row) != ("debit" in row)
    amount = Decimal(row.get("credit", row.get("debit")))
    assert amount > 0
    return amount if "credit" in row else -amount


rows = []
csv_text = io.StringIO()
writer = csv.writer(csv_text, lineterminator="\n")
writer.writerow(["date", "account", "description", "amount"])
net = Decimal(0)
for row in period["transactions"]:
    day, memo = row["day"], row["memo"]
    assert date.fromisoformat(period["firstDay"]) <= date.fromisoformat(day) <= date.fromisoformat(period["lastDay"])
    amount = signed_amount(row)
    net += amount
    rows.append({"date": day, "description": memo, "delta": cents(amount)})
    writer.writerow([day, document["account"], memo, format(amount, "+.2f")])

closing = Decimal(period["closingBalance"])
opening = closing - net
assert opening == Decimal(advice["balance"])
schedule = document["separateSchedule"]
assert date.fromisoformat(schedule["day"]) == date.fromisoformat(period["lastDay"]) + timedelta(days=1)
scheduled_amount = signed_amount(schedule)
print(json.dumps({
    "statement": {
        "batch": document["reference"],
        "start": period["firstDay"],
        "end": period["lastDay"],
        "opening": format(opening, ".2f"),
        "closing": format(closing, ".2f"),
        "csv": csv_text.getvalue(),
    },
    "openingDay": advice["asOf"],
    "openingCents": cents(opening),
    "closingCents": cents(closing),
    "csvLabel": document["account"],
    "rows": rows,
    "scheduled": {"date": schedule["day"], "description": schedule["memo"], "delta": cents(scheduled_amount)},
    "endingCents": cents(closing + scheduled_amount),
    "endingDollars": format(closing + scheduled_amount, ",.2f"),
}))
