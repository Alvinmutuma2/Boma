"""Collision tests: everything that can happen at the same moment. Run: python3 test_collisions.py [fixes.sql ...]"""
import sys, threading, random, time
from k3sim import *

FIXES = tuple(sys.argv[1:])
LAT[0] = 0.04  # 40 ms per database call, like the live server
RESULTS = []


def together(fns):
    """Start every function at the same instant."""
    gate = threading.Barrier(len(fns))
    out = [None] * len(fns)

    def run(i, f):
        try:
            c = conn()
        except Exception as e:
            gate.abort(); out[i] = e; return
        try:
            gate.wait()
        except threading.BrokenBarrierError:
            c.close(); return
        try:
            out[i] = f(c)
        except Exception as e:
            out[i] = e
        c.close()
    ts = [threading.Thread(target=run, args=(i, f)) for i, f in enumerate(fns)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    return out


def test(name):
    def wrap(fn):
        fresh_db(FIXES)
        c = conn()
        try:
            ok, why = fn(c)
        except Exception as e:
            ok, why = False, f"crashed: {e}"
        RESULTS.append((name, ok, why))
        print(("PASS " if ok else "FAIL ") + name + (f"  ·  {why}" if why else ""))
        c.close()
        return fn
    return wrap


@test("1 · 100 people join at the same second")
def _(c):
    ps = Paystack()
    phones = [f"2547{random.randint(10000000, 99999999)}" for _ in range(100)]
    phones = list(dict.fromkeys(phones))
    refs = [stk(c, ps, p) for p in phones]
    for r in refs:
        ps.complete(r)
    together([lambda cc, r=r: settle(cc, ps, r) for r in refs] + [lambda cc, r=r: settle(cc, ps, r) for r in refs])  # webhook + phone poll, each
    users = q(c, "select count(*) n from k3_users", one=True)["n"]
    paid = q(c, "select count(*) n, coalesce(sum(amount),0) s from k3_payments where status='paid'", one=True)
    keys = q(c, "select count(*) n from k3_messages where kind='key'", one=True)["n"]
    ok = users == len(phones) and paid["n"] == len(phones) and float(paid["s"]) == len(phones) and keys == len(phones)
    return ok, f"{len(phones)} joined, {users} members, {paid['n']} paid, KSh {float(paid['s']):.0f} in, {keys} key messages"


@test("2 · one payment confirmed by the webhook and 5 phone checks at once")
def _(c):
    ps = Paystack()
    ref = stk(c, ps, "254711000001", "bc")
    ps.complete(ref)
    out = together([lambda cc: settle(cc, ps, ref) for _ in range(6)])
    n = out.count("settled")
    return n == 1, f"settled {n} time(s): {sorted(set(map(str, out)))}"


@test("3 · a late payment (after 3 min) checked twice at once")
def _(c):
    ps = Paystack(delay=(0.05, 0.15))
    ref = stk(c, ps, "254711000002", "join")
    q(c, "update k3_payments set created_at=now()-interval '5 minutes' where id=%s", (ref,))
    ps.complete(ref)
    # first check claims, then sits in the slow Paystack call; the second arrives meanwhile
    def first(cc):
        return settle(cc, ps, ref)

    def second(cc):
        time.sleep(random.uniform(0.05, 0.35))  # the phone's check lands somewhere in the middle
        return settle(cc, ps, ref)
    tries = 0
    for _ in range(15):
        q(c, "update k3_payments set status='waiting', code=null, receipt=null where id=%s", (ref,))
        q(c, "delete from k3_messages"); q(c, "delete from k3_users")
        ps.tx[ref]["receipt_number"] = "U" + rid(9)
        out = together([first, second])
        tries += 1
        if out.count("settled") > 1:
            keys = q(c, "select count(*) n from k3_messages where kind='key'", one=True)["n"]
            return False, f"settled twice on try {tries}: {keys} key messages for one KSh 1"
    return True, f"settled once on all {tries} tries"


@test("4 · same person, two join payments in flight, both confirmed at once")
def _(c):
    ps = Paystack()
    p = "254711000003"
    r1 = stk(c, ps, p); r2 = rid(12).lower()
    ps.charge(r2, 1); q(c, "insert into k3_payments(id,phone,amount,product) values (%s,%s,1,'join')", (r2, p))
    ps.complete(r1); ps.complete(r2)
    together([lambda cc: settle(cc, ps, r1), lambda cc: settle(cc, ps, r2)])
    real = q(c, "select code from k3_users where phone=%s", (p,), one=True)["code"]
    msgs = q(c, "select body from k3_messages where phone=%s and kind='key'", (p,))
    wrong = [m for m in msgs if real not in m["body"]]
    return not wrong, f"{len(msgs)} key message(s), {len(wrong)} with a key that doesn't open the account"


@test("5 · hand-typed money: 20 grants of 150,000 at once against the 2,000,000 cap")
def _(c):
    q(c, "insert into k3_payments(id,phone,amount,product,status) values ('wire_seed','a@b.co',1000000,'global','paid')")
    together([lambda cc, i=i: q(cc, "insert into k3_payments(id,phone,amount,product,status) values (%s,'a@b.co',150000,'global','paid')", (f"wire_{i}",)) for i in range(20)])
    tot = float(q(c, "select sum(amount) s from k3_payments where id like 'wire\\_%%'", one=True)["s"])
    return tot <= 2000000, f"hand-typed total became KSh {tot:,.0f} (cap 2,000,000)"


@test("6 · a KSh 10,000 loan: 10 repayments of 2,000 typed at once")
def _(c):
    lid = q(c, "insert into k3_loans(phone,name,amount) values ('254711000004','Test',10000) returning id", one=True)["id"]
    together([lambda cc, i=i: q(cc, "select admin_loan_pay(%s,%s,2000,%s)", (SECRET, lid, "UREP" + rid(6))) for i in range(10)])
    paid = float(q(c, "select coalesce(sum(amount),0) s from k3_loan_payments where loan_id=%s", (lid,), one=True)["s"])
    return paid <= 10000, f"repaid KSh {paid:,.0f} on a KSh 10,000 loan"


@test("7 · the same M-Pesa repayment code typed twice at once")
def _(c):
    lid = q(c, "insert into k3_loans(phone,name,amount) values ('254711000005','Test',10000) returning id", one=True)["id"]
    together([lambda cc: q(cc, "select admin_loan_pay(%s,%s,1000,'UDUPE12345')", (SECRET, lid)) for _ in range(5)])
    n = q(c, "select count(*) n from k3_loan_payments where ref='UDUPE12345'", one=True)["n"]
    return n == 1, f"one M-Pesa code recorded {n} time(s)"


@test("8 · a deal paid out twice at once (two different payout codes)")
def _(c):
    code = deal_new(c, "254711000006", "254711000007", 1800)
    q(c, "update k3_deals set status='approved' where code=%s", (code,))
    did = q(c, "select id from k3_deals where code=%s", (code,), one=True)["id"]
    together([lambda cc: q(cc, "select admin_deal_payout(%s,%s,'UPAYOUT001')", (SECRET, did)), lambda cc: q(cc, "select admin_deal_payout(%s,%s,'UPAYOUT002')", (SECRET, did))])
    n = q(c, "select count(*) n from k3_deal_events where deal=%s and kind='paid_out'", (code,), one=True)["n"]
    return n == 1, f"{n} payout(s) recorded for one deal"


@test("9 · a deal: the buyer's payment confirmed by 4 checks at once")
def _(c):
    ps = Paystack()
    code = deal_new(c, "254711000008", "254711000009", 1800)
    ref = deal_pay(c, ps, code)
    ps.complete(ref)
    together([lambda cc: settle(cc, ps, ref) for _ in range(4)])
    d = q(c, "select status from k3_deals where code=%s", (code,), one=True)["status"]
    n = q(c, "select count(*) n from k3_deal_events where deal=%s and kind='paid'", (code,), one=True)["n"]
    return d == "paid" and n == 1, f"deal is '{d}', paid recorded {n} time(s)"


@test("10 · a buyer pays less than the deal price")
def _(c):
    ps = Paystack()
    code = deal_new(c, "254711000010", "254711000011", 1800)
    ref = deal_pay(c, ps, code, pay_amount=500)
    ps.complete(ref)
    settle(c, ps, ref)
    d = q(c, "select status from k3_deals where code=%s", (code,), one=True)["status"]
    p = q(c, "select status, amount from k3_payments where id=%s", (ref,), one=True)
    flagged = q(c, "select count(*) n from k3_deal_events where deal=%s and kind='underpaid'", (code,), one=True)["n"]
    return d == "agreed" and flagged == 1, f"deal '{d}', payment '{p['status']}' KSh {float(p['amount']):.0f}, flagged on the deal: {'yes' if flagged else 'no'}"


@test("11 · a funded project: two results typed at once")
def _(c):
    code = q(c, "select admin_fund_add(%s,'Mama Fua','254711000012','soap','10 clients',5000,'UFUND00001') c", (SECRET,), one=True)["c"]
    fid = q(c, "select id from k3_funds where code=%s", (code,), one=True)["id"]
    together([lambda cc: q(cc, "select admin_fund_result(%s,%s,true,'done')", (SECRET, fid)), lambda cc: q(cc, "select admin_fund_result(%s,%s,false,'missed')", (SECRET, fid))])
    n = q(c, "select count(*) n from k3_fund_events where fund_id=%s and kind in ('delivered','missed')", (fid,), one=True)["n"]
    return n == 1, f"{n} result(s) recorded for one cup"


@test("12 · records can't be rewritten (deal events, loans, ledger)")
def _(c):
    code = deal_new(c, "254711000013", "254711000014", 500)
    lid = q(c, "insert into k3_loans(phone,name,amount) values ('254711000015','T',1000) returning id", one=True)["id"]
    blocked = 0
    for sql in ["update k3_deal_events set note='x' where deal='%s'" % code, "delete from k3_deal_events", "update k3_loans set amount=1 where id=%d" % lid, "delete from k3_loans"]:
        try:
            q(c, sql)
        except psycopg2.Error:
            blocked += 1
    return blocked == 4, f"{blocked} of 4 rewrites blocked"


@test("13 · only the K3nyan's green tick can certify a chama")
def _(c):
    q(c, "insert into k3_users(phone,code) values ('254700000001','K3-AAAAAA')")
    q(c, "insert into k3_chamas(id,owner,name) values ('c1','254700000001','Test chama')")
    try:
        q(c, "update k3_chamas set certified_by='254700000001' where id='c1'")
        return False, "a non-K3nyan certified it"
    except psycopg2.Error:
        pass
    q(c, "update k3_chamas set certified_by='254759610468' where id='c1'")
    at = q(c, "select certified_at from k3_chamas where id='c1'", one=True)["certified_at"]
    return at is not None, "stranger blocked, K3nyan's tick stamped with the time"


print()
f = [r for r in RESULTS if not r[1]]
print(f"{len(RESULTS) - len(f)} passed, {len(f)} failed")
