const toMoney = (value) => {
  const number = Number.parseFloat(value ?? 0);
  return Number.isFinite(number) ? Math.round((number + Number.EPSILON) * 100) / 100 : 0;
};

const normalizeStatus = (value) => String(value || "").trim().toLowerCase();

export const isConfirmedPayment = (payment = {}) =>
  normalizeStatus(payment.status) === "pago";

/**
 * Regra financeira canônica de uma cobrança.
 *
 * O valor em aberto deriva exclusivamente do total líquido da cobrança,
 * pagamentos confirmados e créditos confirmados. Status persistidos em tabelas
 * espelho não participam do cálculo e devem ser sincronizados a partir daqui.
 */
export function calculateChargeTruth({ total = 0, payments = [], credits = [] } = {}) {
  const chargeTotal = Math.max(toMoney(total), 0);
  const paid = toMoney(
    payments
      .filter(isConfirmedPayment)
      .reduce(
        (sum, payment) => sum + Math.max(toMoney(payment.grossAmount ?? payment.amount), 0),
        0,
      ),
  );
  const appliedCredits = toMoney(
    credits
      .filter((credit) => credit.confirmed !== false && normalizeStatus(credit.status) !== "cancelado")
      .reduce((sum, credit) => sum + Math.max(toMoney(credit.amount), 0), 0),
  );
  const settled = toMoney(paid + appliedCredits);
  const openAmount = Math.max(toMoney(chargeTotal - settled), 0);
  const overpaidAmount = Math.max(toMoney(settled - chargeTotal), 0);

  let status = "sem_cobranca";
  if (chargeTotal > 0 && settled <= 0) status = "pendente";
  else if (chargeTotal > 0 && openAmount > 0) status = "parcial";
  else if (chargeTotal > 0 && openAmount === 0) status = "pago";

  return {
    total: chargeTotal,
    paid,
    appliedCredits,
    settled,
    openAmount,
    overpaidAmount,
    status,
  };
}
