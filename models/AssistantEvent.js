import { DataTypes } from "sequelize";
import sequelize from "../database/config.js";

const AssistantEvent = sequelize.define(
  "AssistantEvent",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    tenant_id: { type: DataTypes.STRING(120), allowNull: false },
    user_id: { type: DataTypes.STRING(120), allowNull: false },
    event_type: { type: DataTypes.STRING(40), allowNull: false },
    topic_key: { type: DataTypes.STRING(120), allowNull: true },
    question: { type: DataTypes.TEXT, allowNull: true },
    screen: { type: DataTypes.STRING(120), allowNull: true },
    route: { type: DataTypes.STRING(240), allowNull: true },
    resolved: { type: DataTypes.BOOLEAN, allowNull: true },
    needs_tutorial: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    metadata: { type: DataTypes.JSON, allowNull: true },
  },
  {
    tableName: "assistant_events",
    timestamps: true,
    createdAt: "created_at",
    updatedAt: false,
  },
);

export default AssistantEvent;
