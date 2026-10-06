import sequelize from "../database/config.js";
import { QueryTypes } from "sequelize";

const checks = {
  duplicateFinanceReferences: `
    SELECT "usersId", reference, COUNT(*)::integer AS count
    FROM finances
    WHERE reference ~ '^appointment_'
    GROUP BY "usersId", reference HAVING COUNT(*) > 1
    ORDER BY count DESC LIMIT 100`,
  paymentPaidFinanceOpen: `
    SELECT ap.id, ap."appointmentId", ap."usersId", ap."financeId", f.status AS "financeStatus"
    FROM appointment_payments ap
    JOIN finances f ON f.id = ap."financeId" AND f."usersId" = ap."usersId"
    WHERE ap.status = 'pago' AND f.status <> 'pago'
    LIMIT 100`,
  financePaidPaymentOpen: `
    SELECT ap.id, ap."appointmentId", ap."usersId", ap.status AS "paymentStatus", f.id AS "financeId"
    FROM appointment_payments ap
    JOIN finances f ON f.id = ap."financeId" AND f."usersId" = ap."usersId"
    WHERE f.status = 'pago' AND ap.status <> 'pago'
    LIMIT 100`,
  paidAppointmentProjectionOpen: `
    SELECT a.id, a."usersId", a."paymentStatus", COALESCE(SUM(ap."grossAmount"), 0)::numeric AS paid
    FROM appointments a
    JOIN appointment_payments ap ON ap."appointmentId" = a.id AND ap."usersId" = a."usersId" AND ap.status = 'pago'
    WHERE COALESCE(a."paymentStatus", '') IN ('', 'pending', 'pendente')
    GROUP BY a.id, a."usersId", a."paymentStatus"
    LIMIT 100`,
  orphanPayments: `
    SELECT ap.id, ap."usersId", ap."appointmentId"
    FROM appointment_payments ap
    LEFT JOIN appointments a ON a.id = ap."appointmentId" AND a."usersId" = ap."usersId"
    WHERE a.id IS NULL LIMIT 100`,
  crossTenantFinanceLinks: `
    SELECT ap.id, ap."usersId", f."usersId" AS "financeUsersId", ap."financeId"
    FROM appointment_payments ap
    JOIN finances f ON f.id = ap."financeId"
    WHERE ap."usersId" <> f."usersId" LIMIT 100`,
  exactSignatureGroups: `
    SELECT "usersId", "appointmentId", "dueDate", "paymentMethod",
           ROUND(COALESCE("grossAmount", amount, 0)::numeric, 2) AS amount,
           status, COUNT(*)::integer AS count
    FROM appointment_payments
    WHERE status IN ('pendente', 'pago')
    GROUP BY "usersId", "appointmentId", "dueDate", "paymentMethod",
             ROUND(COALESCE("grossAmount", amount, 0)::numeric, 2), status
    HAVING COUNT(*) > 1 ORDER BY count DESC LIMIT 100`,
};

try {
  const report = {};
  for (const [name, sql] of Object.entries(checks)) {
    const rows = await sequelize.query(sql, { type: QueryTypes.SELECT });
    report[name] = { count: rows.length, rows };
  }
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), readOnly: true, checks: report }, null, 2));
} finally {
  await sequelize.close();
}
