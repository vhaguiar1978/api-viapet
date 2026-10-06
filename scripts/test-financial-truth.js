import test from "node:test";
import assert from "node:assert/strict";
import { calculateChargeTruth } from "../service/financialTruth.js";

const payment = (amount, status = "pago", method = "Dinheiro") => ({
  amount,
  grossAmount: amount,
  status,
  paymentMethod: method,
});
test("cobrança criada permanece pendente", () => {
  assert.deepEqual(calculateChargeTruth({ total: 100 }), {
    total: 100, paid: 0, appliedCredits: 0, settled: 0,
    openAmount: 100, overpaidAmount: 0, status: "pendente",
  });
});

test("pagamento integral zera o aberto", () => {
  const result = calculateChargeTruth({ total: 100, payments: [payment(100)] });
  assert.equal(result.openAmount, 0);
  assert.equal(result.status, "pago");
});

test("pagamento parcial mantém apenas a diferença", () => {
  const result = calculateChargeTruth({ total: 100, payments: [payment(35)] });
  assert.equal(result.openAmount, 65);
  assert.equal(result.status, "parcial");
});

test("dois pagamentos parciais de mesmo valor são ambos contabilizados", () => {
  const result = calculateChargeTruth({ total: 100, payments: [payment(50), payment(50)] });
  assert.equal(result.paid, 100);
  assert.equal(result.status, "pago");
});

test("pagamento superior gera crédito excedente e nunca dívida negativa", () => {
  const result = calculateChargeTruth({ total: 100, payments: [payment(120)] });
  assert.equal(result.openAmount, 0);
  assert.equal(result.overpaidAmount, 20);
  assert.equal(result.status, "pago");
});

test("crédito/desconto confirmado reduz o valor aberto", () => {
  const result = calculateChargeTruth({ total: 100, credits: [{ amount: 10, status: "confirmado" }] });
  assert.equal(result.openAmount, 90);
  assert.equal(result.status, "parcial");
});

test("pagamento cancelado ou estornado não quita cobrança", () => {
  for (const status of ["cancelado", "estornado"]) {
    const result = calculateChargeTruth({ total: 100, payments: [payment(100, status)] });
    assert.equal(result.openAmount, 100);
    assert.equal(result.status, "pendente");
  }
});

test("reabertura após estorno volta a pendente", () => {
  const before = calculateChargeTruth({ total: 100, payments: [payment(100)] });
  const after = calculateChargeTruth({ total: 100, payments: [payment(100, "estornado")] });
  assert.equal(before.status, "pago");
  assert.equal(after.status, "pendente");
});

for (const [name, method] of [
  ["pacote", "Pacotinho"], ["assinatura", "Assinatura"],
  ["serviço avulso", "Serviço"], ["venda de produto", "Venda"],
  ["pagamento pelo caixa", "Caixa"], ["PIX", "PIX"],
  ["cartão", "Cartão"], ["dinheiro", "Dinheiro"],
]) {
  test(`${name}: pagamento confirmado quita a cobrança`, () => {
    const result = calculateChargeTruth({ total: 75, payments: [payment(75, "pago", method)] });
    assert.equal(result.status, "pago");
    assert.equal(result.openAmount, 0);
  });
}

test("arredondamento monetário não cria saldo fantasma", () => {
  const result = calculateChargeTruth({ total: 0.3, payments: [payment(0.1), payment(0.2)] });
  assert.equal(result.openAmount, 0);
  assert.equal(result.status, "pago");
});

test("valores negativos não aumentam a dívida nem reduzem pagamentos válidos", () => {
  const result = calculateChargeTruth({
    total: 100,
    payments: [payment(40), payment(-25)],
    credits: [{ amount: -10, status: "confirmado" }],
  });
  assert.equal(result.paid, 40);
  assert.equal(result.appliedCredits, 0);
  assert.equal(result.openAmount, 60);
  assert.equal(result.status, "parcial");
});

test("entradas monetárias inválidas são tratadas como zero", () => {
  const result = calculateChargeTruth({
    total: "valor inválido",
    payments: [payment("não numérico")],
  });
  assert.equal(result.total, 0);
  assert.equal(result.paid, 0);
  assert.equal(result.openAmount, 0);
  assert.equal(result.status, "sem_cobranca");
});
