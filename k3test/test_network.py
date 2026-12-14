"""Pledges, the proof chain, and a growing network where everyone acts at once.
Run: python3 test_network.py fixes.sql pledges_chain.sql"""
import sys, random, threading, time
from concurrent.futures import ThreadPoolExecutor
from k3sim import *

FIXES = tuple(sys.argv[1:])
LAT[0] = 0.02
OK = []


def check(name, cond, why=""):
    OK.append(cond)
    print(("PASS " if cond else "FAIL ") + name + (f"  ·  {why}" if why else ""))


def fresh(f):
    cc = conn()
    try:
        return f(cc)
    finally:
        cc.close()


def err(c, sql, args=None):
    try:
        q(c, sql, args)
        return None
    except psycopg2.Error as e:
        return e.diag.message_primary


# ================= pledges: from a promise to money, one milestone at a time =================
fresh_db(FIXES)
c = conn()
ps = Paystack()
q(c, "insert into k3_pledges(id,from_party,amount,currency,conditions) values ('p1','Test backer',2000000,'USD','Released against milestones')")
e = err(c, "select admin_pledge_sign(%s,'p1')", (SECRET,))
check("P1 · a pledge can't be signed before it has milestones", e is not None, e)
q(c, "select admin_pledge_milestone_add(%s,'p1','Pilot in 3 saccos',1000000)", (SECRET,))
q(c, "select admin_pledge_milestone_add(%s,'p1','Scale to 50 saccos',1000000)", (SECRET,))
e = err(c, "select admin_pledge_milestone_add(%s,'p1','One more',1)", (SECRET,))
check("P2 · milestones can't add up to more than the pledge", e is not None, e)
q(c, "select admin_pledge_sign(%s,'p1')", (SECRET,))
check("P3 · signing gives the second tick", q(c, "select status from k3_pledges where id='p1'", one=True)["status"] == "signed")
# money typed by hand
q(c, "insert into k3_payments(id,phone,amount,product,status,receipt) values ('wire_x','b@k.co',1000000,'global','paid','WIRE001')")
e = err(c, "select admin_pledge_unlock(%s,'p1',1,'wire_x')", (SECRET,))
check("P4 · money typed by hand can't unlock a milestone", e is not None, e)
# a card payment still waiting
q(c, "insert into k3_users(phone,code) values ('b@k.co','GL-ABCDEF')")
ref_wait = rid(12).lower(); ps.charge(ref_wait, 1000000, "USD")
q(c, "insert into k3_payments(id,phone,amount,product) values (%s,'b@k.co',1000000,'global')", (ref_wait,))
e = err(c, "select admin_pledge_unlock(%s,'p1',1,%s)", (SECRET, ref_wait))
check("P5 · a payment that hasn't been confirmed can't unlock", e is not None, e)
# a KES payment against a USD pledge
r_kes = stk(c, ps, "254711222333", "bc"); ps.complete(r_kes); settle(c, ps, r_kes)
e = err(c, "select admin_pledge_unlock(%s,'p1',1,%s)", (SECRET, r_kes))
check("P6 · shillings can't unlock a dollar milestone", e is not None, e)
# out of order
ps.complete(ref_wait); settle(c, ps, ref_wait)
e = err(c, "select admin_pledge_unlock(%s,'p1',2,%s)", (SECRET, ref_wait))
check("P7 · milestone 2 can't open before milestone 1", e is not None, e)
# the same confirmed payment tried on both milestones at once
outs = []
def try_unlock(n):
    cc = conn()
    try:
        q(cc, "select admin_pledge_unlock(%s,'p1',%s,%s)", (SECRET, n, ref_wait)); outs.append("ok")
    except psycopg2.Error as ex:
        outs.append(ex.diag.message_primary)
    cc.close()
ts = [threading.Thread(target=try_unlock, args=(1,)) for _ in range(4)]
[t.start() for t in ts]; [t.join() for t in ts]
check("P8 · one confirmed US$1,000,000 tried 4 times at once unlocks exactly one milestone", outs.count("ok") == 1, f"{outs.count('ok')} unlock(s)")
e = err(c, "select admin_pledge_unlock(%s,'p1',2,%s)", (SECRET, ref_wait))
check("P9 · a payment that already unlocked a milestone can't unlock another", e is not None, e)
ref2 = rid(12).lower(); ps.charge(ref2, 1000000, "USD")
q(c, "insert into k3_payments(id,phone,amount,product) values (%s,'b@k.co',1000000,'global')", (ref2,)); ps.complete(ref2); settle(c, ps, ref2)
q(c, "select admin_pledge_unlock(%s,'p1',2,%s)", (SECRET, ref2))
st = q(c, "select status from k3_pledges where id='p1'", one=True)["status"]
check("P10 · with every milestone unlocked by real money, the pledge becomes funded", st == "funded", st)
v = q(c, "select k3_chain_verify() v", one=True)["v"]
check("P11 · the proof chain checks out end to end", v["ok"], f"{v['checked']} links")
# someone with full database access edits one old link
q(c, "alter table k3_chain disable trigger k3_chain_locked")
q(c, "update k3_chain set amount = amount + 1 where seq = 2")
q(c, "alter table k3_chain enable trigger k3_chain_locked")
v = q(c, "select k3_chain_verify() v", one=True)["v"]
check("P12 · edit one old record, even as the database owner, and the chain shows exactly where", not v["ok"] and v["broken_at"] == 2, f"broken at link {v.get('broken_at')}")
c.close()


# ================= a network growing, everyone doing something at once =================
fresh_db(FIXES)
c = conn()
ps = Paystack(delay=(0.0, 0.02))
members, lock = [], threading.Lock()
stats = {"lost_claims": 0, "blocked": 0, "short": 0, "failed": 0}
q(c, "insert into k3_loans(phone,name,amount) values ('254700000099','Earner',25000)")
LOAN = q(c, "select id from k3_loans", one=True)["id"]


def phone():
    return f"2547{random.randint(10000000, 99999999)}"


def bump(k):
    with lock:
        stats[k] += 1


def deliver(cc, ref):
    """Paystack's webhook, often delivered twice, plus the phone checking: all at once."""
    out = []
    ts = [threading.Thread(target=lambda: out.append(fresh(lambda x: settle(x, ps, ref)))) for _ in range(random.choice([1, 2, 3]))]
    [t.start() for t in ts]; [t.join() for t in ts]
    bump_n = out.count("lost-claim") + out.count("skip")
    with lock:
        stats["lost_claims"] += bump_n
    return out


def act_join(cc):
    p = phone()
    r = stk(cc, ps, p)
    if not r:
        return
    roll = random.random()
    if roll < 0.05:
        ps.complete(r, status="failed"); bump("failed")
    else:
        ps.complete(r)
    deliver(cc, r)
    if roll >= 0.05:
        with lock:
            members.append(p)


def act_sub(cc):
    if not members:
        return
    r = stk(cc, ps, random.choice(members), random.choice(["bc", "polaris_pro", "chama"]))
    ps.complete(r, paid_kes=None if random.random() > 0.04 else 10)  # a few pay less than the price
    out = deliver(cc, r)
    if "short" in out:
        bump("short")


def act_deal(cc):
    if len(members) < 2:
        return
    b, w = random.sample(members, 2)
    code = deal_new(cc, b, w, random.choice([50, 300, 700, 1800, 5000, 20000, 50000]))
    r = deal_pay(cc, ps, code, pay_amount=None if random.random() > 0.05 else 40)  # some buyers pay too little
    ps.complete(r)
    deliver(cc, r)
    if deal_step(cc, code, "paid", "done", "done_at") and random.random() < 0.9:
        if deal_step(cc, code, "done", "approved", "approved_at"):
            did = q(cc, "select id from k3_deals where code=%s", (code,), one=True)["id"]
            codes = ["U" + rid(9) for _ in range(random.choice([1, 1, 2]))]  # sometimes the payout is typed twice
            ts = [threading.Thread(target=lambda k=k: payout(did, k)) for k in codes]
            [t.start() for t in ts]; [t.join() for t in ts]


def payout(did, k):
    try:
        fresh(lambda x: q(x, "select admin_deal_payout(%s,%s,%s)", (SECRET, did, k)))
    except psycopg2.Error:
        bump("blocked")


def act_loan(cc):
    try:
        q(cc, "select admin_loan_pay(%s,%s,%s,%s)", (SECRET, LOAN, random.choice([500, 1000, 2500]), "U" + rid(9)))
    except psycopg2.Error:
        bump("blocked")


def act_wire(cc):
    try:
        q(cc, "insert into k3_payments(id,phone,amount,product,status) values (%s,'x@y.co',%s,'global','paid')", ("wire_" + rid(8), random.choice([50000, 250000])))
    except psycopg2.Error:
        bump("blocked")


def act_fund(cc):
    code = q(cc, "select admin_fund_add(%s,'Builder','','tools','5 jobs',%s,%s) c", (SECRET, random.choice([2000, 5000]), "U" + rid(9)), one=True)["c"]
    fid = q(cc, "select id from k3_funds where code=%s", (code,), one=True)["id"]
    ts = [threading.Thread(target=lambda d=d: fund_result(fid, d)) for d in (True, False)]
    [t.start() for t in ts]; [t.join() for t in ts]


def fund_result(fid, d):
    try:
        fresh(lambda x: q(x, "select admin_fund_result(%s,%s,%s,'')", (SECRET, fid, d)))
    except psycopg2.Error:
        bump("blocked")


ACTS = [(act_join, 5), (act_sub, 2), (act_deal, 4), (act_loan, 1), (act_wire, 1), (act_fund, 1)]
POOL = [f for f, w in ACTS for _ in range(w)]


def invariants(cc):
    bad = []
    r = q(cc, "select count(*) n from (select receipt from k3_payments where receipt is not null group by 1 having count(*)>1) x", one=True)["n"]
    if r: bad.append(f"{r} receipts used twice")
    paid = q(cc, "select count(*) n, coalesce(sum(amount),0) s from k3_payments where status='paid' and id not like 'wire\\_%%'", one=True)
    links = q(cc, "select count(*) n, coalesce(sum(amount),0) s from k3_chain where kind='payment'", one=True)
    if paid["n"] != links["n"] or float(paid["s"]) != float(links["s"]): bad.append(f"chain has {links['n']} payments, K3 has {paid['n']}")
    r = q(cc, "select count(*) n from k3_deals d where status in ('paid','done','approved','paid_out') and (select count(*) from k3_deal_events e where e.deal=d.code and e.kind='paid')<>1", one=True)["n"]
    if r: bad.append(f"{r} deals paid but not recorded exactly once")
    r = q(cc, "select count(*) n from k3_deals d join k3_payments p on p.id=d.pay_ref where p.amount < d.price + d.send_fee or p.status<>'paid'", one=True)["n"]
    if r: bad.append(f"{r} deals marked paid without enough confirmed money")
    r = q(cc, "select count(*) n from k3_deals d where (select count(*) from k3_deal_events e where e.deal=d.code and e.kind='paid_out')>1", one=True)["n"]
    if r: bad.append(f"{r} deals paid out twice")
    r = q(cc, "select count(*) n from k3_users u where (select count(*) from k3_messages m where m.phone=u.phone and m.kind='key')<>1 or not exists(select 1 from k3_messages m where m.phone=u.phone and m.kind='key' and position(u.code in m.body)>0)", one=True)["n"]
    if r: bad.append(f"{r} members without exactly one true key")
    r = q(cc, "select coalesce(sum(amount),0) s from k3_loan_payments where loan_id=%s", (LOAN,), one=True)["s"]
    if float(r) > 25000: bad.append(f"loan over-repaid: {r}")
    r = q(cc, "select coalesce(sum(amount),0) s from k3_payments where id like 'wire\\_%%'", one=True)["s"]
    if float(r) > 2000000: bad.append(f"hand-typed total {r} over the cap")
    r = q(cc, "select count(*) n from k3_funds f where (select count(*) from k3_fund_events e where e.fund_id=f.id and e.kind in ('delivered','missed'))>1", one=True)["n"]
    if r: bad.append(f"{r} projects with two results")
    v = q(cc, "select k3_chain_verify() v", one=True)["v"]
    if not v["ok"]: bad.append(f"chain broken at {v['broken_at']}")
    return bad, v


print("\nwave  members  payments  KSh confirmed  deals paid out  collisions stopped  chain links  all checks")
all_good = True
for wave, n_actions in enumerate([20, 40, 80, 120, 160, 200], start=1):
    jobs = [random.choice(POOL) for _ in range(n_actions)]
    with ThreadPoolExecutor(max_workers=40) as ex:
        list(ex.map(fresh, jobs))
    bad, v = invariants(c)
    all_good &= not bad
    m = q(c, "select count(*) n from k3_users", one=True)["n"]
    p = q(c, "select count(*) n, coalesce(sum(amount),0) s from k3_payments where status='paid' and id not like 'wire\\_%%'", one=True)
    d = q(c, "select count(*) n from k3_deals where status='paid_out'", one=True)["n"]
    print(f"{wave:>4}  {m:>7}  {p['n']:>8}  {float(p['s']):>13,.0f}  {d:>14}  {stats['lost_claims'] + stats['blocked']:>18}  {v['checked']:>11}  {'✓✓' if not bad else 'FAIL: ' + '; '.join(bad)}")
check("N1 · every check held after every wave", all_good)
under = q(c, "select count(*) n from k3_deal_events where kind='underpaid'", one=True)["n"]
print(f"     also: {stats['short']} short payments refused, {stats['failed']} failed M-Pesa prompts, {under} underpaid deals flagged for refund or top-up")

# one shilling to a million dollars: the two ends of the same path
r1 = stk(c, ps, "254799000001"); ps.complete(r1); settle(c, ps, r1)
q(c, "insert into k3_users(phone,code) values ('big@client.co','GL-ZZZZZZ')")
r2 = rid(12).lower(); ps.charge(r2, 1000000, "USD")
q(c, "insert into k3_payments(id,phone,amount,product) values (%s,'big@client.co',1000000,'global')", (r2,)); ps.complete(r2); settle(c, ps, r2)
ends = q(c, "select p.amount, p.product, ch.seq, left(ch.hash,12) h from k3_payments p join k3_chain ch on ch.ref=p.receipt where p.id in (%s,%s) order by p.amount", (r1, r2))
check("N2 · KSh 1 and US$1,000,000 take the same path: confirmed, chained, provable",
      len(ends) == 2, " · ".join(f"{e['product']} {float(e['amount']):,.0f} → link #{e['seq']} {e['h']}…" for e in ends))
v = q(c, "select k3_chain_verify() v", one=True)["v"]
check("N3 · the final chain checks out", v["ok"], f"{v['checked']} links, head {v['head'][:16]}…")
print(f"\n{sum(OK)} passed, {len(OK) - sum(OK)} failed")
