"use strict";

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    const names = tables.map((table) => (typeof table === "string" ? table : table.tableName));
    if (!names.includes("assistant_events")) {
      await queryInterface.createTable("assistant_events", {
        id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
        tenant_id: { type: Sequelize.STRING(120), allowNull: false },
        user_id: { type: Sequelize.STRING(120), allowNull: false },
        event_type: { type: Sequelize.STRING(40), allowNull: false },
        topic_key: { type: Sequelize.STRING(120), allowNull: true },
        question: { type: Sequelize.TEXT, allowNull: true },
        screen: { type: Sequelize.STRING(120), allowNull: true },
        route: { type: Sequelize.STRING(240), allowNull: true },
        resolved: { type: Sequelize.BOOLEAN, allowNull: true },
        needs_tutorial: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
        metadata: { type: Sequelize.JSON, allowNull: true },
        created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      });
    }
    const indexes = await queryInterface.showIndex("assistant_events");
    if (!indexes.some((item) => item.name === "idx_assistant_events_tenant_date")) {
      await queryInterface.addIndex("assistant_events", ["tenant_id", "created_at"], { name: "idx_assistant_events_tenant_date" });
    }
    if (!indexes.some((item) => item.name === "idx_assistant_events_type_topic")) {
      await queryInterface.addIndex("assistant_events", ["event_type", "topic_key"], { name: "idx_assistant_events_type_topic" });
    }
  },

  async down(queryInterface) {
    await queryInterface.dropTable("assistant_events");
  },
};
