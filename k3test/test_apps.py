"""K3 Pay for apps: the app's price is enforced by K3, many buyers at once, and every sale lands in the proof chain."""
import threading
from k3sim import *
LAT[0] = 0.02
fresh_db(("fixes.sql", "pledges_chain.sql", "apps.sql"))
c = conn(); ps = Paystack(); OK = []
def check(n, cond, why=""):
    OK.append(cond); print(("PASS " if cond else "FAIL ") + n + (f"  ·  {why}" if why else ""))
q(c, "insert into k3_users(phone,code) values ('254711000100','K3-OWNER1')")
q(c, "insert into k3_app_products(id,owner,app,name,price) values ('ap_abcd1234','254711000100','Mama Fua','Wash 5 kg',500)")
def buy(phone, pay=500):
    cc = conn(); ref = rid(12).lower(); ps.charge(ref, pay)
    q(cc, "insert into k3_payments(id,phone,amount,product) values (%s,%s,500,'app:ap_abcd1234')", (ref, phone)); cc.close(); return ref
refs = [buy(f"25472{i:07d}") for i in range(30)]
for r in refs: ps.complete(r)
ts = [threading.Thread(target=lambda r=r: [settle(conn(), ps, r) for _ in range(2)]) for r in refs]  # webhook + phone check each
[t.start() for t in ts]; [t.join() for t in ts]
paid = q(c, "select count(*) n, sum(amount) s from k3_payments where product='app:ap_abcd1234' and status='paid'", one=True)
check("A1 · 30 buyers pay the same app at once, each confirmed twice: 30 sales, no doubles", paid["n"] == 30, f"{paid['n']} sales, KSh {float(paid['s']):,.0f}")
short = buy("254799999999", pay=100); ps.complete(short, paid_kes=100); settle(c, ps, short)
st = q(c, "select status, reason from k3_payments where id=%s", (short,), one=True)
check("A2 · paying KSh 100 for a KSh 500 app product doesn't count as paid", st["status"] == "failed", f"{st['status']}: {st['reason']}")
links = q(c, "select count(*) n from k3_chain where kind='payment'", one=True)["n"]
check("A3 · every real sale is in the proof chain, the short one isn't", links == 30, f"{links} links")
v = q(c, "select k3_chain_verify() v", one=True)["v"]
check("A4 · the chain checks out", v["ok"], f"{v['checked']} links")
print(f"\n{sum(OK)} passed, {len(OK)-sum(OK)} failed")
