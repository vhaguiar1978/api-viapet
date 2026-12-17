"use strict";

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn("transport_settings", "smartZones", { type: Sequelize.JSON, allowNull: true });
    await queryInterface.addColumn("transport_settings", "smartZonesHistory", { type: Sequelize.JSON, allowNull: false, defaultValue: [] });
    await queryInterface.addColumn("custumers", "logisticsZoneColor", { type: Sequelize.STRING(16), allowNull: true });
    await queryInterface.addColumn("custumers", "logisticsSectorCode", { type: Sequelize.STRING(2), allowNull: true });
    await queryInterface.addColumn("custumers", "logisticsDistanceKm", { type: Sequelize.DECIMAL(8, 2), allowNull: true });
  },
  async down(queryInterface) {
    await queryInterface.removeColumn("custumers", "logisticsDistanceKm");
    await queryInterface.removeColumn("custumers", "logisticsSectorCode");
    await queryInterface.removeColumn("custumers", "logisticsZoneColor");
    await queryInterface.removeColumn("transport_settings", "smartZonesHistory");
    await queryInterface.removeColumn("transport_settings", "smartZones");
  },
};
