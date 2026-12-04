// Local test for the Sổ Chi Tiêu Trọ Cloudflare worker.
// Drives worker.fetch with a Durable Object fake (the real LedgerStore
// class, one instance per normalized room code, in-memory storage) and
// asserts every business rule of the hardened ledger contract with exact
// numbers. Run: node tests/local-test.mjs
import worker, { LedgerStore } from '../worker.mjs';

class DOStorageFake {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.has(k) ? this.m.get(k) : undefined; }
  async put(k, v) { this.m.set(k, v); }
  async delete(k) { this.m.delete(k); }
}
class LedgerNamespaceFake {
  constructor() { this.records = new Map(); }
  idFromName(name) { return String(name); }
  get(id) {
    const key = String(id);
    if (!this.records.has(key)) {
      const state = { storage: new DOStorageFake() };
      const inst = new LedgerStore(state, {});
      const rawFetch = inst.fetch.bind(inst);
      inst.fetch = async (input, init) => {
        const req = typeof input === 'string' ? new Request(input, init) : input;
        return rawFetch(req);
      };
      this.records.set(key, { state, inst });
    }
    return this.records.get(key).inst;
  }
}
const env = { LEDGERS_DO: new LedgerNamespaceFake() };
const ctx = { waitUntil() {} };

let passed = 0;
function assert(cond, label) {
  if (!cond) throw new Error('ASSERT FAILED: ' + label);
  passed += 1;
  console.log('  ok -', label);
}
async function act(body) {
  const req = new Request('https://test/api/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, env, ctx);
  return res.json();
}
async function enter(code, name, password) {
  return act({ action: 'enterroom', code, name, password });
}
async function state(token) { return act({ action: 'getstate', token }); }

// A room driver: enter members, expose their tokens.
async function makeRoom(code, names) {
  const tokens = {};
  for (const n of names) {
    const r = await enter(code, n, 'pw-' + n);
    assert(r.ok, 'enter ' + n + ' into ' + code);
    tokens[n] = r.token;
  }
  return tokens;
}

// ===========================================================================
// 1. Gate rules: create, wrong password blocked, diacritic + spacing match
// ===========================================================================
{
  const r1 = await enter('tro-a', 'An', 'matkhau1');
  assert(r1.ok && r1.token && r1.memberId, 'first enter creates room + member');
  assert(r1.members.length === 1 && r1.members[0] === 'An', 'members list has An');

  const bad = await enter('tro-a', 'An', 'sai-roi');
  assert(!bad.ok && /Sai mật khẩu/.test(bad.error), 'wrong password blocked with clear message');

  const noPw = await enter('tro-a', 'An', '');
  assert(!noPw.ok && /Chưa nhập mật khẩu/.test(noPw.error), 'missing password named');
  const noCode = await enter('', 'An', 'x');
  assert(!noCode.ok && /mã phòng/.test(noCode.error), 'missing code named');

  // Spacing-insensitive room code: 'tro a' finds 'tro-a'? No — codes drop
  // spaces only: 'troa' style. Use a numeric code like the real one.
  const c1 = await enter('777 888', 'Bình', 'pw1');
  assert(c1.ok, 'enter with spaced code creates room');
  const c2 = await enter('777888', 'Bình', 'pw1');
  assert(c2.ok && c2.memberId === c1.memberId, '"777 888" and "777888" are the same room + member');

  // Diacritic-insensitive name: 'Mái' finds 'Mai'
  const m1 = await enter('tro-b', 'Mai', 'pw-mai');
  assert(m1.ok, 'Mai created');
  const m2 = await enter('tro-b', 'Mái', 'pw-mai');
  assert(m2.ok && m2.memberId === m1.memberId, '"Mái" finds Mai (same member)');
  const m3 = await enter('tro-b', '  mai ', 'pw-mai');
  assert(m3.ok && m3.memberId === m1.memberId, 'case/space-insensitive name finds Mai');
}

// ===========================================================================
// 2. Split rounding: 100000 / 3 → 33334 / 33333 / 33333 (earliest gets +1)
// ===========================================================================
{
  const t = await makeRoom('tro-split', ['Một', 'Hai', 'Ba']);
  const s0 = await state(t['Một']);
  const ids = s0.members.map((m) => m.id);
  const add = await act({ action: 'addexpense', token: t['Một'], desc: 'Tiền nước', amount: 100000, kind: 'shared' });
  assert(add.ok, 'shared expense added');
  const shares = add.expense.shares;
  assert(shares[ids[0]] === 33334 && shares[ids[1]] === 33333 && shares[ids[2]] === 33333,
    'split 100000/3 = 33334/33333/33333 in member order');
  assert(Object.values(shares).reduce((a, b) => a + b, 0) === 100000, 'shares sum exactly to amount');
  assert(add.expense.payerId === s0.me.id, 'payer is the requester');

  // Client-supplied payer is ignored.
  const add2 = await act({ action: 'addexpense', token: t['Hai'], desc: 'Bẫy payer', amount: 5000, kind: 'shared', payerId: ids[0] });
  assert(add2.ok && add2.expense.payerId !== ids[0], 'client payerId ignored, payer = requester');
}

// ===========================================================================
// 3. Shared 90000 by 2 → settlement transfer exactly 45000; close locks it
// ===========================================================================
{
  const t = await makeRoom('tro-settle', ['An', 'Bình']);
  await act({ action: 'addexpense', token: t['An'], desc: 'Mua chung', amount: 90000, kind: 'shared' });
  const per = await act({ action: 'addperiod', token: t['An'], name: 'Đợt 1' });
  assert(per.ok, 'period created');
  // A second open period is refused.
  const per2 = await act({ action: 'addperiod', token: t['An'], name: 'Đợt chồng' });
  assert(!per2.ok, 'second open period refused');
  // Open-period preview already sees the (unattached) expense.
  const prev = await act({ action: 'getperiodsettlement', token: t['An'], periodId: per.period.id });
  assert(prev.ok && !prev.closed, 'open settlement is a preview');
  const sA = await state(t['An']);
  const anId = sA.me.id, binhId = sA.members.find((m) => m.name === 'Bình').id;
  assert(prev.settlement.transfers.length === 1 && prev.settlement.transfers[0].fromId === binhId &&
    prev.settlement.transfers[0].toId === anId && prev.settlement.transfers[0].amount === 45000,
    'preview: Bình → An exactly 45000');
  const closed = await act({ action: 'closeperiod', token: t['An'], periodId: per.period.id });
  assert(closed.ok && closed.period.closed, 'period closed');
  assert(closed.period.settlement.transfers.length === 1 && closed.period.settlement.transfers[0].amount === 45000,
    'stored settlement: exactly one transfer of 45000');
  const again = await act({ action: 'getperiodsettlement', token: t['An'], periodId: per.period.id });
  assert(again.ok && again.closed && again.settlement.transfers[0].amount === 45000, 'closed settlement served from storage');
  const reclose = await act({ action: 'closeperiod', token: t['An'], periodId: per.period.id });
  assert(!reclose.ok, 're-closing a closed period refused');

  // Later rows never touch the closed period's settlement.
  await act({ action: 'addexpense', token: t['Bình'], desc: 'Sau chốt', amount: 20000, kind: 'shared' });
  const per3 = await act({ action: 'addperiod', token: t['An'], name: 'Đợt 2' });
  const closed3 = await act({ action: 'closeperiod', token: t['An'], periodId: per3.period.id });
  assert(closed3.period.settlement.transfers.length === 1 &&
    closed3.period.settlement.transfers[0].fromId === anId && closed3.period.settlement.transfers[0].amount === 10000,
    'second period settles only its own rows (An → Bình 10000)');
  const again1 = await act({ action: 'getperiodsettlement', token: t['An'], periodId: per.period.id });
  assert(again1.settlement.transfers[0].amount === 45000, 'first period settlement unchanged forever');
}

// ===========================================================================
// 4. Personal debt = full amount; payments; self-pay blocked; amount cap
// ===========================================================================
{
  const t = await makeRoom('tro-debt', ['Chủ', 'Nợ']);
  const sC = await state(t['Chủ']);
  const chuId = sC.me.id, noId = sC.members.find((m) => m.name === 'Nợ').id;
  const add = await act({ action: 'addexpense', token: t['Chủ'], desc: 'Ứng tiền xe', amount: 70000, kind: 'personal', debtorId: noId });
  assert(add.ok && add.expense.shares[noId] === 70000, 'personal debt: debtor owes the full 70000');
  const selfDebt = await act({ action: 'addexpense', token: t['Chủ'], desc: 'Tự nợ', amount: 1000, kind: 'personal', debtorId: chuId });
  assert(!selfDebt.ok, 'personal debt to self blocked');
  const pay = await act({ action: 'addpayment', token: t['Nợ'], toId: chuId, amount: 70000 });
  assert(pay.ok && pay.payment.fromId === noId, 'payment recorded from the requester');
  const selfPay = await act({ action: 'addpayment', token: t['Nợ'], toId: noId, amount: 1000 });
  assert(!selfPay.ok && /chính mình/.test(selfPay.error), 'self-payment blocked server-side');
  const per = await act({ action: 'addperiod', token: t['Chủ'], name: 'Đợt nợ' });
  const closed = await act({ action: 'closeperiod', token: t['Chủ'], periodId: per.period.id });
  assert(closed.period.settlement.transfers.length === 0, 'debt fully repaid → no transfers');

  const over = await act({ action: 'addexpense', token: t['Chủ'], desc: 'Quá cap', amount: 100000000001, kind: 'shared' });
  assert(!over.ok, 'amount above 100 tỷ cap refused');
  const atCap = await act({ action: 'addexpense', token: t['Chủ'], desc: 'Đúng cap', amount: 100000000000, kind: 'shared' });
  assert(atCap.ok, 'amount exactly at cap accepted');
  const zero = await act({ action: 'addexpense', token: t['Chủ'], desc: 'Không đồng', amount: 0, kind: 'shared' });
  assert(!zero.ok, 'zero amount refused');
}

// ===========================================================================
// 5. Change proposals: 100% rule, partial NOT applied, rejection cancels,
//    requester cannot vote, cancel by requester, delete via proposal,
//    closed-period rows frozen, period reopen via proposal
// ===========================================================================
{
  const t = await makeRoom('tro-prop', ['A', 'B', 'C']);
  const add = await act({ action: 'addexpense', token: t['A'], desc: 'Gạo', amount: 90000, kind: 'shared' });
  const expId = add.expense.id;
  const prop = await act({ action: 'proposechange', token: t['A'], targetType: 'expense', targetId: expId, change: { amount: 120000 } });
  assert(prop.ok && !prop.applied, 'proposal created, not applied');
  const propId = prop.proposal.id;
  const selfVote = await act({ action: 'respondchange', token: t['A'], proposalId: propId, approve: true });
  assert(!selfVote.ok, 'requester cannot vote on own proposal');
  const vB = await act({ action: 'respondchange', token: t['B'], proposalId: propId, approve: true });
  assert(vB.ok && !vB.applied, 'B approved — still NOT applied (C pending)');
  const mid = await state(t['A']);
  assert(mid.expenses.find((e) => e.id === expId).amount === 90000, 'expense unchanged at partial approval');
  const vC = await act({ action: 'respondchange', token: t['C'], proposalId: propId, approve: true });
  assert(vC.ok && vC.applied, 'applied the moment the last member approves');
  const after = await state(t['A']);
  const edited = after.expenses.find((e) => e.id === expId);
  assert(edited.amount === 120000, 'expense amount now 120000');
  const shareSum = Object.values(edited.shares).reduce((a, b) => a + b, 0);
  assert(shareSum === 120000, 'shares recomputed to the new amount');

  // Rejection cancels.
  const prop2 = await act({ action: 'proposechange', token: t['A'], targetType: 'expense', targetId: expId, change: { amount: 1 } });
  const rej = await act({ action: 'respondchange', token: t['B'], proposalId: prop2.proposal.id, approve: false });
  assert(rej.ok && rej.cancelled, 'one rejection cancels the proposal');
  const after2 = await state(t['A']);
  assert(after2.expenses.find((e) => e.id === expId).amount === 120000, 'rejected change never applied');
  assert(after2.proposals.length === 0, 'cancelled proposal no longer pending');

  // Not-your-entry proposals refused; cancel by requester works.
  const notMine = await act({ action: 'proposechange', token: t['B'], targetType: 'expense', targetId: expId, change: { amount: 5 } });
  assert(!notMine.ok, 'cannot propose editing someone else\'s entry');
  const prop3 = await act({ action: 'proposechange', token: t['A'], targetType: 'expense', targetId: expId, change: { delete: true } });
  assert(prop3.ok, 'delete proposal created');
  const cancel = await act({ action: 'cancelchange', token: t['A'], proposalId: prop3.proposal.id });
  assert(cancel.ok, 'requester can withdraw own proposal');
  const after3 = await state(t['A']);
  assert(after3.expenses.some((e) => e.id === expId), 'withdrawn delete never applied');

  // Delete applies at 100%.
  const prop4 = await act({ action: 'proposechange', token: t['A'], targetType: 'expense', targetId: expId, change: { delete: true } });
  await act({ action: 'respondchange', token: t['B'], proposalId: prop4.proposal.id, approve: true });
  const delDone = await act({ action: 'respondchange', token: t['C'], proposalId: prop4.proposal.id, approve: true });
  assert(delDone.applied, 'delete applied at 100%');
  const after4 = await state(t['A']);
  assert(!after4.expenses.some((e) => e.id === expId), 'expense deleted after unanimous approval');

  // Closed-period rows are frozen; reopening needs a proposal.
  const addX = await act({ action: 'addexpense', token: t['A'], desc: 'Đóng băng', amount: 30000, kind: 'shared' });
  const per = await act({ action: 'addperiod', token: t['A'], name: 'Đợt khoá' });
  await act({ action: 'closeperiod', token: t['A'], periodId: per.period.id });
  const frozen = await act({ action: 'proposechange', token: t['A'], targetType: 'expense', targetId: addX.expense.id, change: { amount: 1 } });
  assert(!frozen.ok, 'editing a row of a closed period refused');
  const reopen = await act({ action: 'proposechange', token: t['B'], targetType: 'period', targetId: per.period.id, change: { reopen: true } });
  assert(reopen.ok, 'any member may propose reopening a closed period');
  await act({ action: 'respondchange', token: t['A'], proposalId: reopen.proposal.id, approve: true });
  const reDone = await act({ action: 'respondchange', token: t['C'], proposalId: reopen.proposal.id, approve: true });
  assert(reDone.applied, 'reopen applied at 100%');
  const stRe = await state(t['A']);
  const reopened = stRe.periods.find((p) => p.id === per.period.id);
  assert(!reopened.closed && reopened.settlement === null, 'period open again, settlement cleared');
}

// ===========================================================================
// 6. Profile changes: need others' approval; 1-person room applies at once;
//    password change needs the correct current password
// ===========================================================================
{
  const t = await makeRoom('tro-profile', ['Tên Cũ', 'Bạn Cùng']);
  const oldMemberId = (await state(t['Tên Cũ'])).me.id;
  const wrongCur = await act({ action: 'proposeprofilechange', token: t['Tên Cũ'], newName: 'Tên Mới', currentPassword: 'sai' });
  assert(!wrongCur.ok, 'profile change with wrong current password refused');
  const prop = await act({ action: 'proposeprofilechange', token: t['Tên Cũ'], newName: 'Tên Mới', currentPassword: 'pw-Tên Cũ' });
  assert(prop.ok && !prop.applied, 'profile proposal pending others\' approval');
  const midState = await state(t['Tên Cũ']);
  assert(midState.me.name === 'Tên Cũ', 'name unchanged before approval');
  const hidden = JSON.stringify(midState.profileProposals);
  assert(!/newHash|salt/.test(hidden), 'getstate never leaks password hashes/salts');
  const ok = await act({ action: 'respondprofilechange', token: t['Bạn Cùng'], proposalId: prop.proposal.id, approve: true });
  assert(ok.applied, 'profile change applied at 100% of others');
  const re = await enter('tro-profile', 'Tên Mới', 'pw-Tên Cũ');
  assert(re.ok && re.memberId === oldMemberId, 'sign-in works under the new name');

  const solo = await makeRoom('tro-solo', ['Một Mình']);
  const soloProp = await act({ action: 'proposeprofilechange', token: solo['Một Mình'], newPassword: 'pw-moi', currentPassword: 'pw-Một Mình' });
  assert(soloProp.ok && soloProp.applied, '1-person room: profile change applies immediately');
  const oldFail = await enter('tro-solo', 'Một Mình', 'pw-Một Mình');
  assert(!oldFail.ok, 'old password dead after immediate change');
  const newOk = await enter('tro-solo', 'Một Mình', 'pw-moi');
  assert(newOk.ok, 'new password works after immediate change');
}

// ===========================================================================
// 7. Password reset: 100% of OTHERS, rejection cancels, old-password sign-in
//    cancels, 1-person room impossible, requester cannot vote
// ===========================================================================
{
  const t = await makeRoom('tro-reset', ['Quên', 'Duyệt Một', 'Duyệt Hai']);
  const sQ = await state(t['Quên']);
  const quenId = sQ.me.id;
  const req = await act({ action: 'requestpasswordreset', code: 'tro-reset', name: 'Quên', newPassword: 'pw-reset' });
  assert(req.ok && req.needed === 2, 'reset requested, needs both other members');
  const st1 = await act({ action: 'getpasswordresetstatus', code: 'tro-reset', name: 'Quên' });
  assert(st1.state === 'pending' && st1.needed === 2 && st1.approved === 0, 'status: pending 0/2');
  // The requester still holds a session here — but may not vote.
  const selfVote = await act({ action: 'respondpasswordreset', token: t['Quên'], resetId: req.resetId, approve: true });
  assert(!selfVote.ok, 'requester cannot approve own reset');
  const v1 = await act({ action: 'respondpasswordreset', token: t['Duyệt Một'], resetId: req.resetId, approve: true });
  assert(v1.ok && !v1.applied, 'one approval: not yet effective');
  const st2 = await act({ action: 'getpasswordresetstatus', code: 'tro-reset', name: 'Quên' });
  assert(st2.approved === 1 && st2.state === 'pending', 'status: pending 1/2');
  const v2 = await act({ action: 'respondpasswordreset', token: t['Duyệt Hai'], resetId: req.resetId, approve: true });
  assert(v2.ok && v2.applied, 'reset effective at 100% of others');
  const oldIn = await enter('tro-reset', 'Quên', 'pw-Quên');
  assert(!oldIn.ok, 'old password fails after reset');
  const newIn = await enter('tro-reset', 'Quên', 'pw-reset');
  assert(newIn.ok && newIn.memberId === quenId, 'new password works after reset, same account');

  // Rejection cancels.
  const req2 = await act({ action: 'requestpasswordreset', code: 'tro-reset', name: 'Quên', newPassword: 'pw-x' });
  const rej = await act({ action: 'respondpasswordreset', token: t['Duyệt Một'], resetId: req2.resetId, approve: false });
  assert(rej.cancelled, 'one rejection cancels the reset');
  const stillIn = await enter('tro-reset', 'Quên', 'pw-reset');
  assert(stillIn.ok, 'current password still works after rejected reset');

  // Signing in with the OLD password cancels a pending reset.
  const req3 = await act({ action: 'requestpasswordreset', code: 'tro-reset', name: 'Quên', newPassword: 'pw-y' });
  assert(req3.ok, 'third reset requested');
  const signIn = await enter('tro-reset', 'Quên', 'pw-reset');
  assert(signIn.ok, 'sign-in with current password succeeds');
  const st3 = await act({ action: 'getpasswordresetstatus', code: 'tro-reset', name: 'Quên' });
  assert(st3.state === 'cancelled', 'pending reset auto-cancelled by old-password sign-in');

  // Reset for a nonexistent room / member, and in a 1-person room.
  const noRoom = await act({ action: 'requestpasswordreset', code: 'khong-co', name: 'Ai', newPassword: 'x' });
  assert(!noRoom.ok && /Không thấy phòng/.test(noRoom.error), 'reset in missing room refused clearly');
  const solo = await makeRoom('tro-solo2', ['Lẻ']);
  const soloReset = await act({ action: 'requestpasswordreset', code: 'tro-solo2', name: 'Lẻ', newPassword: 'x' });
  assert(!soloReset.ok && /chỉ có mình bạn/.test(soloReset.error), '1-person room: reset impossible, explained');
  void solo;
}

// ===========================================================================
// 8. History is personal: a private debt between A and C is invisible to B;
//    shared events do reach everyone; sessions are enforced
// ===========================================================================
{
  const t = await makeRoom('tro-hist', ['Anh', 'Bình', 'Chi']);
  const sA = await state(t['Anh']);
  const chiId = sA.members.find((m) => m.name === 'Chi').id;
  await act({ action: 'addexpense', token: t['Anh'], desc: 'Bí mật riêng', amount: 50000, kind: 'personal', debtorId: chiId });
  await act({ action: 'addexpense', token: t['Anh'], desc: 'Việc chung', amount: 30000, kind: 'shared' });
  const hB = (await state(t['Bình'])).history.map((h) => h.text).join('\n');
  assert(!hB.includes('Bí mật riêng'), 'B\'s history has NO trace of the A↔C private debt');
  assert(hB.includes('Việc chung'), 'B\'s history does include the shared expense');
  const hC = (await state(t['Chi'])).history.map((h) => h.text).join('\n');
  assert(hC.includes('Bí mật riêng'), 'C (the debtor) sees the private debt in own history');
  const hA = (await state(t['Anh'])).history.map((h) => h.text).join('\n');
  assert(hA.includes('Bí mật riêng') && hA.includes('Việc chung'), 'A sees both own entries');

  const bogus = await act({ action: 'getstate', token: 'khong.co.token' });
  assert(!bogus.ok, 'bogus token rejected');
  const out = await act({ action: 'logout', token: t['Bình'] });
  assert(out.ok, 'logout ok');
  const afterOut = await act({ action: 'getstate', token: t['Bình'] });
  assert(!afterOut.ok, 'session dead after logout');
}

// ===========================================================================
// 9. Lazy seed of room 614240: KK enters → KK + Mai exist, Mai unclaimed;
//    Mai claims by name + any password; wrong password blocked after claim.
//    (Local fake only — the live room is never probed.)
// ===========================================================================
{
  const kk = await enter('614240', 'KK', 'pw-kk-dat');
  assert(kk.ok, 'KK enters 614240');
  assert(kk.members.length === 2 && kk.members[0] === 'KK' && kk.members[1] === 'Mai',
    'seed created exactly KK + Mai');
  const sKK = await state(kk.token);
  const maiSeed = sKK.members.find((m) => m.name === 'Mai');
  assert(maiSeed && maiSeed.claimed === false, 'Mai starts UNCLAIMED');
  assert(sKK.expenses.length === 0 && sKK.payments.length === 0, 'seeded ledger starts empty');

  const kkWrong = await enter('614240', 'KK', 'pw-sai');
  assert(!kkWrong.ok, 'KK wrong password blocked after claim');

  const maiClaim = await enter('614 240', 'Mái', 'bat-ky-gi');
  assert(maiClaim.ok && maiClaim.memberId === maiSeed.id, 'Mai claims her seeded account via "614 240" + "Mái" + any password');
  const maiWrong = await enter('614240', 'Mai', 'pw-khac');
  assert(!maiWrong.ok, 'Mai wrong password blocked after her claim');
  const maiOk = await enter('614240', 'Mai', 'bat-ky-gi');
  assert(maiOk.ok, 'Mai signs in with the password she claimed with');

  // A different first entrant would have cancelled the seed — verify on a
  // separate code that no seeding happens for other codes.
  const other = await enter('614241', 'KK', 'pw');
  assert(other.ok && other.members.length === 1, 'no seeding outside 614240');
}

// ===========================================================================
// 9b. Persistent login: the session token is issued once and reused
// ===========================================================================
{
  const t1 = await enter('tro-stay', 'Ong', 'pw-ong');
  assert(t1.ok && t1.token, 'stay: first enter issues a token');
  const t2 = await enter('tro-stay', 'Ong', 'pw-ong');
  assert(t2.ok && t2.token === t1.token, 'stay: signing in again returns the SAME token (no rotation)');
  const stOld = await state(t1.token);
  assert(stOld.ok, 'stay: the first saved token still works after signing in again');
}

// ===========================================================================
// 10. Payment QR codes: personal QR per member + landlord QR by the creator
// ===========================================================================
{
  const tk = await makeRoom('tro-qr', ['Chu', 'Ban']);
  const st0 = await state(tk.Chu);
  const chuId = st0.me.id;
  const banId = st0.members.find((m) => m.name === 'Ban').id;
  assert(st0.room.creatorId === chuId, 'qr: creator is the first member');
  assert(st0.room.hasOwnerQr === false && st0.members.every((m) => !m.hasQr), 'qr: no QRs at first');

  const IMG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const set1 = await act({ action: 'setmyqr', token: tk.Ban, image: IMG });
  assert(set1.ok, 'qr: member sets own QR');
  const st1 = await state(tk.Chu);
  assert(st1.members.find((m) => m.id === banId).hasQr === true, 'qr: state flags the member QR without carrying the image');
  assert(st1.members.find((m) => m.id === banId).qrVer === 1, 'qr: first set bumps qrVer to 1');
  const set2 = await act({ action: 'setmyqr', token: tk.Ban, image: IMG });
  assert(set2.ok, 'qr: member re-sets own QR');
  const st1b = await state(tk.Chu);
  assert(st1b.members.find((m) => m.id === banId).qrVer === 2, 'qr: re-set bumps qrVer to 2');
  assert(!JSON.stringify(st1).includes('base64'), 'qr: state payload never embeds image data');
  const got = await act({ action: 'getqr', token: tk.Chu, memberId: banId });
  assert(got.ok && got.image === IMG && got.name === 'Ban', 'qr: another member fetches the QR on demand');

  const badImg = await act({ action: 'setmyqr', token: tk.Ban, image: 'https://evil.example/qr.png' });
  assert(!badImg.ok, 'qr: non-data-URL image rejected');
  const bigImg = await act({ action: 'setmyqr', token: tk.Ban, image: 'data:image/png;base64,' + 'A'.repeat(400001) });
  assert(!bigImg.ok, 'qr: oversized image rejected');

  const notCreator = await act({ action: 'setownerqr', token: tk.Ban, image: IMG });
  assert(!notCreator.ok && /người tạo phòng/.test(notCreator.error), 'qr: non-creator cannot set the landlord QR');
  const byCreator = await act({ action: 'setownerqr', token: tk.Chu, image: IMG });
  assert(byCreator.ok, 'qr: creator sets the landlord QR');
  const st2 = await state(tk.Ban);
  assert(st2.room.hasOwnerQr === true, 'qr: state flags the landlord QR');
  assert(st2.room.ownerQrVer === 1, 'qr: landlord set bumps ownerQrVer to 1');
  const gotOwner = await act({ action: 'getownerqr', token: tk.Ban });
  assert(gotOwner.ok && gotOwner.image === IMG, 'qr: any member fetches the landlord QR');

  const pay1 = await act({ action: 'setmypay', token: tk.Ban, accName: '  Nguyen Van Ban ', accNo: '0123 456 789', phone: '0901 234 567' });
  assert(pay1.ok, 'pay: member saves bank details');
  const stp = await state(tk.Chu);
  const banPay = stp.members.find((m) => m.id === banId).pay;
  assert(banPay && banPay.accName === 'Nguyen Van Ban', 'pay: holder name trimmed and in state');
  assert(banPay.accNo === '0123456789', 'pay: account number stored digits-only');
  assert(banPay.phone === '0901234567', 'pay: phone stored digits-only');
  const ownerDeny = await act({ action: 'setownerpay', token: tk.Ban, accName: 'X', accNo: '1', phone: '' });
  assert(!ownerDeny.ok && /người tạo phòng/.test(ownerDeny.error), 'pay: non-creator cannot set landlord details');
  const ownerOk = await act({ action: 'setownerpay', token: tk.Chu, accName: 'Chu Tro', accNo: '999888777', phone: '0912000111' });
  assert(ownerOk.ok, 'pay: creator sets landlord details');
  const stp2 = await state(tk.Ban);
  assert(stp2.room.ownerPay && stp2.room.ownerPay.accNo === '999888777', 'pay: landlord details visible to the room in state');

  const del = await act({ action: 'setmyqr', token: tk.Ban, image: '' });
  assert(del.ok, 'qr: empty image clears my QR');
  const got2 = await act({ action: 'getqr', token: tk.Chu, memberId: banId });
  assert(got2.ok && got2.image === null, 'qr: cleared QR reads back as none');
  const delOwner = await act({ action: 'setownerqr', token: tk.Chu, image: '' });
  assert(delOwner.ok, 'qr: creator clears the landlord QR');
}

// ===========================================================================
// 10b. Member removal: everyone else must agree, balance must be settled
// ===========================================================================
{
  const tk = await makeRoom('tro-rm', ['Anh', 'Binh', 'Chi']);
  const st = await state(tk.Anh);
  const anhId = st.me.id;
  const binhId = st.members.find((m) => m.name === 'Binh').id;

  const self = await act({ action: 'proposeremoval', token: tk.Anh, targetId: anhId });
  assert(!self.ok, 'rm: cannot propose removing yourself');

  await act({ action: 'addexpense', token: tk.Anh, desc: 'Chia ba', amount: 100000, kind: 'shared' });
  const blocked = await act({ action: 'proposeremoval', token: tk.Anh, targetId: binhId });
  assert(!blocked.ok && /chưa quyết toán/.test(blocked.error), 'rm: member with an unsettled balance cannot be removed');

  await act({ action: 'addpayment', token: tk.Binh, toId: anhId, amount: 33333 });
  const prop = await act({ action: 'proposeremoval', token: tk.Anh, targetId: binhId });
  assert(prop.ok && !prop.applied, 'rm: proposal created, waiting for the other votes');
  const st2 = await state(tk.Chi);
  assert(st2.removals.length === 1 && st2.removals[0].targetId === binhId, 'rm: pending removal visible in state');
  const rid = st2.removals[0].id;

  const tvote = await act({ action: 'respondremoval', token: tk.Binh, proposalId: rid, approve: true });
  assert(!tvote.ok, 'rm: the target cannot vote on their own removal');

  const dec = await act({ action: 'respondremoval', token: tk.Chi, proposalId: rid, approve: false });
  assert(dec.ok, 'rm: a voter may decline');
  const st3 = await state(tk.Anh);
  assert(st3.removals.length === 0 && st3.members.length === 3, 'rm: declined proposal cancelled, nobody removed');

  const prop2 = await act({ action: 'proposeremoval', token: tk.Anh, targetId: binhId });
  assert(prop2.ok, 'rm: second proposal created');
  const st4 = await state(tk.Chi);
  const app = await act({ action: 'respondremoval', token: tk.Chi, proposalId: st4.removals[0].id, approve: true });
  assert(app.ok && app.applied, 'rm: unanimous approval removes the member');
  const st5 = await state(tk.Anh);
  assert(st5.members.length === 2 && !st5.members.some((m) => m.id === binhId), 'rm: member gone from the room');
  assert(st5.former.length === 1 && st5.former[0].name === 'Binh', 'rm: former member name kept for old rows');
  const deadState = await state(tk.Binh);
  assert(!deadState.ok, 'rm: removed member session is dead');

  const tk2 = await makeRoom('tro-rm2', ['Mot', 'Hai']);
  const st6 = await state(tk2.Mot);
  const haiId = st6.members.find((m) => m.name === 'Hai').id;
  const imm = await act({ action: 'proposeremoval', token: tk2.Mot, targetId: haiId });
  assert(imm.ok && imm.applied, 'rm: two-person room applies at once (the proposer is everyone else)');
}

// ===========================================================================
// 11. Page serving: GET / returns the embedded page with no-store
// ===========================================================================
{
  const req = new Request('https://test/', { method: 'GET' });
  const res = await worker.fetch(req, env, ctx);
  const html = await res.text();
  assert(res.status === 200 && html.includes('Sổ Chi Tiêu Trọ'), 'page served at /');
  assert((res.headers.get('cache-control') || '').includes('no-store'), 'page has Cache-Control: no-store');
  assert(html.includes('Ghi khoản chi') && html.includes('Ghi đã trả'), 'page has both big action buttons');
  const apiRes = await worker.fetch(new Request('https://test/api/nope', { method: 'GET' }), env, ctx);
  assert(apiRes.status === 404, 'unknown /api path 404s as JSON');
}

console.log('\nALL ' + passed + ' ASSERTIONS PASSED');
