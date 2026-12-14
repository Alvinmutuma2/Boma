"""K3 money test bench.

Runs K3's real database rules (copied from Supabase into a private Postgres) and the
K3 Pay settle logic (ported line for line from k3pay-paystack.ts) against a pretend Paystack.
Every statement autocommits, like the Supabase client does, so races behave as they would live.
"""
import os, random, string, threading, time, hashlib, subprocess
import psycopg2, psycopg2.extras

HOST, PORT = "/tmp/pgk3", 5499
HERE = os.path.dirname(os.path.abspath(__file__))
SECRET = "test-pass"


def conn(db="k3t"):
    c = psycopg2.connect(host=HOST, port=PORT, user="postgres", dbname=db)
    c.autocommit = True
    return c


def q(c, sql, args=None, one=False):
    with c.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(sql, args)
        if cur.description is None:
            return cur.rowcount
        rows = cur.fetchall()
        return (rows[0] if rows else None) if one else rows


LAT = [0.0]  # network time between K3's server and the database, per call (Supabase is ~20-80 ms away)


def qn(c, sql, args=None, one=False):
    if LAT[0]:
        time.sleep(random.uniform(LAT[0] / 2, LAT[0]))
    return q(c, sql, args, one)


def fresh_db(extra=()):
    """A brand-new database with K3's schema, plus any fix files given."""
    root = conn("postgres")
    q(root, "drop database if exists k3t with (force)")
    q(root, "create database k3t")
    root.close()
    for f in ("schema.sql", *extra):
        subprocess.run(["psql", "-q", "-v", "ON_ERROR_STOP=1", "-h", HOST, "-p", str(PORT), "-U", "postgres", "-d", "k3t", "-f", os.path.join(HERE, f)],
                       check=True, capture_output=True)


def rid(n=10, prefix=""):
    return prefix + "".join(random.choices(string.ascii_uppercase + string.digits, k=n))


# ---------- pretend Paystack ----------
class Paystack:
    def __init__(self, delay=(0.0, 0.03)):
        self.tx = {}
        self.delay = delay
        self.lock = threading.Lock()

    def charge(self, ref, amount_kes, currency="KES"):
        with self.lock:
            self.tx[ref] = {"status": "ongoing", "amount": int(round(amount_kes * 100)), "currency": currency, "receipt_number": None, "reference": ref}

    def complete(self, ref, paid_kes=None, status="success"):
        with self.lock:
            t = self.tx[ref]
            t["status"] = status
            if paid_kes is not None:
                t["amount"] = int(round(paid_kes * 100))
            if status == "success":
                t["receipt_number"] = "U" + rid(9)

    def verify(self, ref):
        time.sleep(random.uniform(*self.delay))  # network time: where races happen
        with self.lock:
            t = self.tx.get(ref)
            return dict(t) if t else None


# ---------- K3 Pay, ported from k3pay-paystack.ts ----------
PRODUCTS = {
    "join": {"prefix": "K3", "amount": 1, "days": None, "currency": "KES"},
    "global": {"prefix": "GL", "amount": 1000000, "days": None, "currency": "USD"},
    "bc": {"prefix": "BC", "amount": 6000, "days": 30, "currency": "KES"},
    "chama": {"prefix": "CH", "amount": 2000, "days": None, "currency": "KES"},
    "polaris_pro": {"prefix": "PP", "amount": 1500, "days": 30, "currency": "KES"},
}
MEMBER = {"join", "global"}


def make_code(prefix="K3"):
    return prefix + "-" + rid(6)


def stk(c, ps, phone, product="join"):
    """POST /stk: records a waiting payment and asks Paystack for the prompt."""
    product = product if product in PRODUCTS and PRODUCTS[product]["currency"] == "KES" else "join"
    if product == "join" and q(c, "select 1 from k3_users where phone=%s", (phone,), one=True):
        return None
    ref = rid(12).lower()
    price = PRODUCTS[product]["amount"]
    ps.charge(ref, price)
    q(c, "insert into k3_payments(id,phone,amount,product) values (%s,%s,%s,%s)", (ref, phone, price, product))
    return ref


def welcome(c, phone, code, receipt, product="join"):
    u = qn(c, "select code from k3_users where phone=%s", (phone,), one=True)
    if u:
        return u["code"]
    try:
        qn(c, "insert into k3_users(phone,code) values (%s,%s)", (phone, code))
    except psycopg2.Error:
        pass  # the Supabase client returns the error and the code carries on
    try:
        qn(c, "insert into k3_messages(phone,from_k3,kind,body) values (%s,true,'key',%s)", (phone, f"✓ KSh 1 received · ref {receipt}\nYour K3 key: {code}"))
    except psycopg2.Error:
        pass
    return code


def settle(c, ps, ref, product_table=PRODUCTS):
    row = qn(c, "select phone,product,status,created_at,extract(epoch from now()-created_at) age from k3_payments where id=%s", (ref,), one=True)
    if not row:
        return "none"
    if row["status"] == "settling" and row["age"] > 180:
        qn(c, "update k3_payments set status='waiting' where id=%s and status='settling'", (ref,))
        row["status"] = "waiting"
    if row["status"] != "waiting":
        return "skip"
    t = ps.verify(ref)
    if not t:
        return "none"
    product = row["product"] or "join"
    prod = product_table.get(product, product_table["join"])
    if t["status"] == "success":
        if t["currency"] != prod["currency"] or t["amount"] < prod["amount"] * 100:
            qn(c, "update k3_payments set status='failed', reason='Paid less than the price', done_at=now() where id=%s and status='waiting'", (ref,))
            return "short"
        claim = qn(c, "update k3_payments set status='settling' where id=%s and status='waiting' returning id", (ref,))
        if not claim:
            return "lost-claim"
        receipt = (t["receipt_number"] or ref).upper()
        fresh = make_code(prod["prefix"])
        key = welcome(c, row["phone"], fresh, receipt, product) if product in MEMBER else fresh
        try:
            qn(c, "update k3_payments set status='paid', code=%s, receipt=%s, amount=%s, done_at=now() where id=%s",
              (fresh if key == fresh else make_code(prod["prefix"]), receipt, t["amount"] / 100, ref))
        except psycopg2.Error:
            qn(c, "update k3_payments set status='waiting' where id=%s and status='settling'", (ref,))
            return "error"
        return "settled"
    if t["status"] in ("failed", "abandoned", "reversed"):
        qn(c, "update k3_payments set status='failed', reason='Payment not completed', done_at=now() where id=%s and status='waiting'", (ref,))
        return "failed"
    return "pending"


# ---------- k3deal, ported from k3deal/index.ts ----------
def send_fee(cut):
    return 20 if cut <= 1500 else 40 if cut <= 20000 else 60


def deal_new(c, buyer, worker, price):
    code = "D-" + rid(6)
    fee = round(price * 0.02)
    q(c, "insert into k3_deals(code,buyer,worker_phone,worker_name,worker_token,what,price,send_fee) values (%s,%s,%s,'W','tok','job',%s,%s)",
      (code, buyer, worker, price, send_fee(price - fee)))
    q(c, "insert into k3_deal_events(deal,kind) values (%s,'agreed')", (code,))
    return code


def deal_pay(c, ps, code, pay_amount=None):
    d = q(c, "select * from k3_deals where code=%s", (code,), one=True)
    if d["status"] != "agreed":
        return None
    total = float(d["price"]) + d["send_fee"]
    ref = rid(12).lower()
    ps.charge(ref, total if pay_amount is None else pay_amount)
    q(c, "insert into k3_payments(id,phone,amount,product,deal) values (%s,%s,%s,'deal',%s)", (ref, d["buyer"], total, code))
    return ref


def deal_step(c, code, frm, to, col):
    return q(c, f"update k3_deals set status=%s, {col}=now() where code=%s and status=%s returning id", (to, code, frm))
