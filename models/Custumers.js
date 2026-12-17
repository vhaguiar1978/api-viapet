import { DataTypes } from "sequelize";
import sequelize from "../database/config.js";

const Custumers = sequelize.define(
  "Custumers",
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    usersId: {
      type: DataTypes.UUID,
    },
    name: {
      type: DataTypes.STRING,
    },
    email: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    cpf: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    birthDate: {
      type: DataTypes.DATE,
      allowNull: true,
      defaultValue: null,
    },
    phone: {
      type: DataTypes.STRING,
    },
    address: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    city: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    bairro: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    grupo: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    profissao: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    rg: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    state: {
      type: DataTypes.STRING,
    },
    complement: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    observation: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    status: {
      type: DataTypes.BOOLEAN,
      defaultValue: true,
    },
    lastBirthdayMessage: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    latitude: DataTypes.DECIMAL(10, 7),
    longitude: DataTypes.DECIMAL(10, 7),
    geocodedAt: DataTypes.DATE,
    geocodeStatus: { type: DataTypes.STRING, defaultValue: "pending" },
    logisticsRegionId: DataTypes.UUID,
    logisticsZoneColor: DataTypes.STRING(16),
    logisticsSectorCode: DataTypes.STRING(2),
    logisticsDistanceKm: DataTypes.DECIMAL(8, 2),
    taxiDogNotifications: { type: DataTypes.JSON, defaultValue: {} },
  },
  {
    timestamps: true,
    tableName: "custumers",
  }
);

export default Custumers;
