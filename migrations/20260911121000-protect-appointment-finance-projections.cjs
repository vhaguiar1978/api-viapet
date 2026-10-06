"use strict";

module.exports = {
  async up(queryInterface) {
    // Não escolhe nem apaga registros automaticamente. Se houver legado
    // inconsistente, a migration para com a quantidade e exige reconciliação.
    const [duplicates] = await queryInterface.sequelize.query(`
      SELECT "usersId", reference, COUNT(*)::integer AS count
      FROM finances
      WHERE reference ~ '^appointment_'
      GROUP BY "usersId", reference
      HAVING COUNT(*) > 1
      LIMIT 20
    `);
    if (duplicates.length) {
      const error = new Error(
        `Existem ${duplicates.length} referência(s) financeiras duplicadas. ` +
        "Execute a auditoria/reconciliação antes de aplicar a constraint.",
      );
      error.code = "FINANCE_DUPLICATES_REQUIRE_REVIEW";
      error.details = duplicates;
      throw error;
    }

    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_finances_appointment_reference
      ON finances ("usersId", reference)
      WHERE reference ~ '^appointment_'
    `);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(
      "DROP INDEX IF EXISTS uq_finances_appointment_reference",
    );
  },
};
