"use strict";

module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable("appointment_payments");
    if (!table.idempotencyKey) {
      await queryInterface.addColumn("appointment_payments", "idempotencyKey", {
        type: Sequelize.STRING(160),
        allowNull: true,
        comment: "Chave da operação no cliente; impede repetição da mesma baixa",
      });
    }

    // A assinatura antiga confundia duas parcelas legítimas iguais com retry.
    await queryInterface.sequelize.query(
      "DROP INDEX IF EXISTS uq_appointment_payments_exact_signature",
    );
    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_appointment_payments_idempotency
      ON appointment_payments ("usersId", "idempotencyKey")
      WHERE "idempotencyKey" IS NOT NULL
    `);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(
      "DROP INDEX IF EXISTS uq_appointment_payments_idempotency",
    );
    const table = await queryInterface.describeTable("appointment_payments");
    if (table.idempotencyKey) {
      await queryInterface.removeColumn("appointment_payments", "idempotencyKey");
    }
  },
};
