import test from "node:test";
import assert from "node:assert/strict";
import { buildBillingProfile } from "../service/billingAccess.js";
import {
  checkLoginRateLimit,
  recordFailedLogin,
  resetLoginProtectionForTests,
} from "../service/loginProtection.js";

test("trial ativo usa trial_end e ignora vencimento legado do usuário", () => {
  const trialEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const profile = buildBillingProfile(
    { expirationDate: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) },
    { plan_type: "trial", status: "active", trial_end: trialEnd, amount: 0 },
    { reminderDays: 7, promotionalMonths: 3 },
  );

  assert.equal(profile.isActiveTrial, true);
  assert.equal(profile.accessBlocked, false);
  assert.equal(profile.expirationDate, trialEnd.toISOString());
});

test("limite bloqueia a conta após cinco senhas incorretas", () => {
  resetLoginProtectionForTests();
  const context = { ip: "203.0.113.10", account: "admin@viapet.app" };
  for (let attempt = 0; attempt < 5; attempt += 1) recordFailedLogin(context, 1_000);
  const result = checkLoginRateLimit(context, 1_001);
  assert.equal(result.allowed, false);
  assert.ok(result.retryAfterSeconds > 0);
});

test("tentativas de contas distintas também são limitadas por IP", () => {
  resetLoginProtectionForTests();
  for (let attempt = 0; attempt < 12; attempt += 1) {
    recordFailedLogin({ ip: "203.0.113.20", account: `fake-${attempt}@example.com` }, 2_000);
  }
  assert.equal(
    checkLoginRateLimit({ ip: "203.0.113.20", account: "other@example.com" }, 2_001).allowed,
    false,
  );
});
