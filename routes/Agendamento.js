import express from "express";
import Appointment from "../models/Appointment.js";
import auth from "../middlewares/auth.js";
import Pets from "../models/Pets.js";
import Custumers from "../models/Custumers.js";
import Services from "../models/Services.js";
import Settings from "../models/Settings.js";
import Users from "../models/Users.js";
import AppointmentItem from "../models/AppointmentItem.js";
import AppointmentPayment from "../models/AppointmentPayment.js";
import AppointmentStatusHistory from "../models/AppointmentStatusHistory.js";
import { logActivity } from "../service/activityLogger.js";
import { Op } from "sequelize";
import {
  mensagemPacotinho,
  mensagemAgendamento,
  mensagemMotorista,
} from "../service/whatsapp.js";
import Finance from "../models/Finance.js";
import Sales from "../models/Sales.js";
import SaleItems from "../models/SaleItem.js";
import Products from "../models/Products.js";
import sequelize from "../database/config.js";
import Drivers from "../models/Drivers.js";
import DriverChecklistShare from "../models/DriverChecklistShare.js";
import TransportJob from "../models/TransportJob.js";
import TransportEvent from "../models/TransportEvent.js";
import { sendTransportCustomerMessage } from "../service/transportWhatsapp.js";
import TransportMessageLog from "../models/TransportMessageLog.js";
import crypto from "crypto";
import {
  hydrateAppointmentsWithFinancialDetails,
  syncAppointmentFinance,
  repairDeliveredAppointmentPayments,
  DELIVERED_APPOINTMENT_STATUSES,
} from "../service/appointmentFinance.js";

const router = express.Router();

const REQUIRED_APPOINTMENT_FIELDS = [
  "petId",
  "customerId",
  "serviceId",
  "type",
  "date",
  "time",
];

function getMissingRequiredFields(payload, requiredFields) {
  return requiredFields.filter((field) => {
    const value = payload?.[field];
    return value === undefined || value === null || value === "";
  });
}

async function findAppointmentDuplicate({
  establishmentId,
  petId,
  serviceId,
  date,
  time,
  excludeId = "",
  packageGroupId = "",
  packageNumber = 0,
  transaction,
}) {
  const where = {
    usersId: establishmentId,
    petId,
    serviceId,
    date,
    time,
    status: { [Op.notIn]: ["cancelado", "cancelada", "canceled", "cancelled"] },
  };
  if (excludeId) where.id = { [Op.ne]: excludeId };

  const candidates = await Appointment.findAll({
    where,
    attributes: ["id", "date", "time", "packageGroupId", "packageNumber", "packageMax"],
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  return candidates[0] || null;
}

function duplicateAppointmentResponse(res, duplicate) {
  return res.status(409).json({
    code: "APPOINTMENT_DUPLICATE_CONFIRMATION_REQUIRED",
    message: "Ja existe um agendamento para este pet, servico, data e horario.",
    data: { appointmentId: duplicate.id, date: duplicate.date, time: duplicate.time },
  });
}

function isComandaManagedFinanceReference(reference) {
  return /^appointment_(payment:|balance:|free:)/.test(String(reference || ""));
}

function buildAppointmentFinancePayload({
  description,
  totalAmount,
  date,
  type,
  observation,
  userId,
  establishmentId,
}) {
  return {
    type: "entrada",
    description,
    amount: totalAmount,
    date: new Date(date),
    dueDate: new Date(date),
    category: "Serviços",
    subCategory: type,
    expenseType: "variavel",
    frequency: "unico",
    paymentMethod: "Pendente",
    status: "pendente",
    reference: "appointment",
    notes: observation,
    createdBy: userId,
    usersId: establishmentId,
  };
}

function decodeDriverChecklistToken(token) {
  try {
    if (!token) return null;
    const decoded = Buffer.from(String(token), "base64").toString("utf8");
    const payload = JSON.parse(decoded);
    return {
      date: String(payload?.date || "").slice(0, 10),
      rows: Array.isArray(payload?.rows) ? payload.rows : [],
    };
  } catch {
    return null;
  }
}

function getDriverChecklistDateKey(value) {
  const raw = String(value || "");
  const directMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (directMatch) return directMatch[1];
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString().slice(0, 10);
}

async function resolveDriverChecklistToken(token) {
  const normalizedToken = String(token || "").trim();
  if (!normalizedToken) return null;

  const legacyPayload = decodeDriverChecklistToken(normalizedToken);
  if (legacyPayload?.rows?.length) return legacyPayload;

  const share = await DriverChecklistShare.findOne({
    where: {
      token: normalizedToken,
      expiresAt: { [Op.gt]: new Date() },
    },
  });
  if (!share) return null;

  return {
    token: share.token,
    date: String(share.date || "").slice(0, 10),
    rows: Array.isArray(share.rows) ? share.rows : [],
  };
}

function normalizeAgendaTypeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function matchesRequestedAgendaType(appointment, requestedType) {
  const normalizedType = normalizeAgendaTypeText(requestedType);
  if (!normalizedType || !["estetica", "clinica"].includes(normalizedType)) {
    return true;
  }

  const serviceText = normalizeAgendaTypeText(
    `${appointment?.Service?.name || ""} ${appointment?.Service?.category || ""}`,
  );
  const nameText = normalizeAgendaTypeText(appointment?.Service?.name || "");
  const explicitType = normalizeAgendaTypeText(appointment?.type || "");
  const nameLooksAesthetic = /banho|tosa|estetica|hidrat/.test(nameText);
  const nameLooksClinic = /clinica|consulta|exame|vacina|procedimento|cirurgia|retorno|atendimento/.test(nameText);
  const serviceLooksAesthetic = nameLooksAesthetic || (!nameLooksClinic && /banho|tosa|estetica|hidrat/.test(serviceText));
  const serviceLooksClinic = nameLooksClinic || (!nameLooksAesthetic && /clinica|consulta|exame|vacina|procedimento|cirurgia/.test(serviceText));

  if (normalizedType === "estetica") {
    return serviceLooksAesthetic || (explicitType === "estetica" && !serviceLooksClinic);
  }

  return serviceLooksClinic || (explicitType === "clinica" && !serviceLooksAesthetic);
}

const SHARED_DRIVER_CHECKLIST_STATUSES = [
  "Buscar pet",
  "Entregar pet",
  "Sem status",
  "Realizado",
  "pickup_started", "arrived_pickup", "pet_collected", "at_shop", "ready_delivery",
  "delivery_started", "arrived_delivery", "delivered", "cancelled",
];

function sanitizeDriverChecklistRows(rows, allowedIds) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => allowedIds.has(String(row?.id || "")))
    .slice(0, 200)
    .map((row) => ({
      id: String(row.id),
      hour: String(row.hour || "").slice(0, 8),
      tutor: String(row.tutor || "").slice(0, 180),
      pet: String(row.pet || "").slice(0, 120),
      address: String(row.address || "").slice(0, 500),
      service: String(row.service || "").slice(0, 300),
      note: String(row.note || "").slice(0, 500),
      completed: Boolean(row.completed || row.deliveredChecked),
      driverStatus: String(row.driverStatus || row.status || "").slice(0, 40),
      status: String(row.driverStatus || row.status || "").slice(0, 40),
    }));
}

async function updateSharedDriverChecklistStatus(req, res, nextStatus) {
  const { id } = req.params;
  const checklist = await resolveDriverChecklistToken(req.body?.token);

  if (!checklist || !checklist.rows.some((row) => String(row?.id) === String(id))) {
    return res.status(403).json({
      message: "Link do motorista invalido ou expirado.",
    });
  }

  if (!SHARED_DRIVER_CHECKLIST_STATUSES.includes(nextStatus)) {
    return res.status(400).json({
      message: 'Status invalido. Use "Buscar pet", "Entregar pet", "Realizado" ou "Sem status".',
    });
  }

  const appointment = await Appointment.findByPk(id);
  if (!appointment) {
    return res.status(404).json({
      message: "Agendamento nao encontrado",
    });
  }

  const appointmentDate = getDriverChecklistDateKey(appointment.date);
  if (checklist.date && appointmentDate && checklist.date !== appointmentDate) {
    return res.status(409).json({
      message: "Esse servico nao pertence a data desta lista.",
    });
  }

  await appointment.update({ driver_status: nextStatus });

  const transportJob = await TransportJob.findOne({ where: { appointmentId: id } });
  if (transportJob) {
    const previousTransportStatus = transportJob.status;
    await transportJob.update({ status: nextStatus });
    await TransportEvent.create({
      usersId: transportJob.usersId,
      transportJobId: transportJob.id,
      appointmentId: id,
      eventType: nextStatus,
      previousStatus: previousTransportStatus,
      newStatus: nextStatus,
      actorName: "Motorista",
      metadata: { sharedChecklist: true, sendWhatsapp: Boolean(req.body?.sendWhatsapp) },
    });
  }

  if (checklist.token) {
    const nextRows = checklist.rows.map((row) =>
      String(row?.id) === String(id)
        ? {
            ...row,
            driverStatus: nextStatus,
            status: nextStatus,
            completed: nextStatus === "Realizado",
          }
        : row,
    );
    await DriverChecklistShare.update({ rows: nextRows }, { where: { token: checklist.token } });
  }

  if (["Buscar pet", "Entregar pet", "pickup_started", "delivery_started"].includes(nextStatus) && req.body?.sendWhatsapp !== false) {
    const normalizedMessageEvent = ["Entregar pet", "delivery_started"].includes(nextStatus) ? "delivery_started" : "pickup_started";
    const idempotencyKey = `${transportJob?.id || id}:${normalizedMessageEvent}:${new Date().toISOString().slice(0, 10)}`;
    const existingMessage = await TransportMessageLog.findOne({ where: { idempotencyKey } });
    if (existingMessage?.status === "sent") {
      return res.status(200).json({ message: "Status atualizado; mensagem ja havia sido enviada.", data: { appointmentId: appointment.id, driverStatus: appointment.driver_status }, whatsapp: { status: "sent", duplicatePrevented: true } });
    }
    const messageLog = existingMessage || (transportJob ? await TransportMessageLog.create({ usersId: transportJob.usersId, transportJobId: transportJob.id, eventType: normalizedMessageEvent, idempotencyKey, status: "pending" }) : null);
    try {
      const sentMessage = await sendTransportCustomerMessage({ appointmentId: id, eventType: normalizedMessageEvent });
      if (messageLog) await messageLog.update({ status: sentMessage.status, recipient: sentMessage.recipient || null, message: sentMessage.message || null, sentAt: sentMessage.status === "sent" ? new Date() : null });
      return res.status(200).json({
        message: "Status do motorista atualizado com sucesso",
        data: {
          appointmentId: appointment.id,
          driverStatus: appointment.driver_status,
        },
      });
    } catch (messageError) {
      if (messageLog) await messageLog.update({ status: "failed", error: messageError.message });
      console.error("Erro ao enviar mensagem do motorista:", messageError);
      return res.status(200).json({
        message: "Status atualizado, mas houve um erro ao enviar a mensagem",
        data: {
          appointmentId: appointment.id,
          driverStatus: appointment.driver_status,
        },
        messageError: messageError.message,
      });
    }
  }

  return res.status(200).json({
    message: "Status do motorista atualizado com sucesso",
    data: {
      appointmentId: appointment.id,
      driverStatus: appointment.driver_status,
    },
  });
}

// Criar novo agendamento
router.post("/appointments", auth, async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const missingFields = getMissingRequiredFields(
      req.body,
      REQUIRED_APPOINTMENT_FIELDS,
    );
    if (missingFields.length > 0) {
      await transaction.rollback();
      return res.status(400).json({
        message: "Dados obrigatorios ausentes",
        missingFields,
      });
    }
    const {
      petId,
      customerId,
      serviceId,
      responsibleId,
      sellerName,
      type,
      date,
      time,
      observation,
      secondaryServiceId,
      tertiaryServiceId,
      instagram,
      facebook,
      whatsapp,
      tiktok,
      skipFinance,
      packageGroupId,
      package: isPackage,
      packageNumber,
      packageMax,
      allowDuplicate,
    } = req.body;

    // Verifica se o pet existe e pertence ao estabelecimento
    const pet = await Pets.findOne({
      where: {
        id: petId,
        usersId: req.user.establishment,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!pet) {
      await transaction.rollback();
      return res.status(404).json({ message: "Pet não encontrado" });
    }

    if (!allowDuplicate) {
      const duplicate = await findAppointmentDuplicate({
        establishmentId: req.user.establishment,
        petId,
        serviceId,
        date,
        time,
        packageGroupId,
        packageNumber,
        transaction,
      });
      if (duplicate) {
        await transaction.rollback();
        return duplicateAppointmentResponse(res, duplicate);
      }
    }

    // Busca o cliente para enviar mensagem
    const customer = await Custumers.findOne({
      where: {
        id: customerId,
        usersId: req.user.establishment,
      },
      transaction,
    });

    if (!customer) {
      await transaction.rollback();
      return res.status(404).json({ message: "Cliente não encontrado" });
    }

    // Busca o serviço para incluir na mensagem e valor
    const service = await Services.findOne({
      where: {
        id: serviceId,
        establishment: req.user.establishment,
      },
      transaction,
    });

    if (!service) {
      await transaction.rollback();
      return res.status(404).json({ message: "Serviço não encontrado" });
    }

    // Calcula o valor total do agendamento
    let totalAmount = Number(service.price || 0);

    // Adiciona valores de serviços secundários e terciários se existirem
    if (secondaryServiceId) {
      const secondaryService = await Services.findOne({
        where: {
          id: secondaryServiceId,
          establishment: req.user.establishment,
        },
      });
      if (secondaryService) {
        totalAmount += Number(secondaryService.price || 0);
      }
    }

    if (tertiaryServiceId) {
      const tertiaryService = await Services.findOne({
        where: {
          id: tertiaryServiceId,
          establishment: req.user.establishment,
        },
      });
      if (tertiaryService) {
        totalAmount += Number(tertiaryService.price || 0);
      }
    }

    // Cria a transação financeira
    const finance = skipFinance ? null : await Finance.create({
      type: "entrada",
      description: `Agendamento - ${service.name} - ${pet.name}`,
      amount: totalAmount,
      date: new Date(date),
      dueDate: new Date(date),
      category: "Serviços",
      subCategory: type,
      expenseType: "variavel",
      frequency: "unico",
      paymentMethod: "Pendente",
      status: "pendente",
      reference: "appointment",
      notes: observation,
      createdBy: req.user.id,
      usersId: req.user.establishment,
    }, { transaction });

    const appointment = await Appointment.create({
      usersId: req.user.establishment,
      petId,
      customerId,
      serviceId,
      responsibleId,
      sellerName,
      type,
      date,
      time,
      observation,
      secondaryServiceId,
      tertiaryServiceId,
      instagram,
      facebook,
      whatsapp,
      tiktok,
      financeId: finance?.id || null,
      package: Boolean(isPackage) || Number(packageMax || 0) > 1,
      packageNumber:
        packageNumber !== undefined && packageNumber !== null && String(packageNumber).trim() !== ""
          ? Number(packageNumber)
          : null,
      packageMax:
        packageMax !== undefined && packageMax !== null && String(packageMax).trim() !== ""
          ? Number(packageMax)
          : null,
      packageGroupId: packageGroupId || null,
    }, { transaction });

    // Busca as configurações de mensagem do WhatsApp
    const settings = await Settings.findOne({
      where: { usersId: req.user.establishment },
      transaction,
    });

    // Verifica se o cliente tem telefone e se as configurações permitem envio de mensagem
    await transaction.commit();

    if (customer.phone && settings?.notifyClient) {
      try {
        await mensagemAgendamento(appointment.id);
      } catch (notifyError) {
        console.error(
          "Erro ao enviar mensagem de confirmação do agendamento:",
          notifyError,
        );
      }
    }

    logActivity({
      req,
      modulo: "agenda",
      acao: "appointment_created",
      descricao: `Novo agendamento criado`,
      entidadeTipo: "appointment",
      entidadeId: appointment.id,
      metadata: {
        date: appointment.date,
        hour: appointment.hour,
        type: appointment.type,
      },
    });

    return res.status(201).json({
      message: "Agendamento criado com sucesso",
      data: appointment,
    });
  } catch (error) {
    if (!transaction.finished) {
      await transaction.rollback();
    }
    console.error("Erro ao criar agendamento:", error);
    logActivity({
      req,
      modulo: "agenda",
      acao: "save_error",
      descricao: `Erro ao criar agendamento: ${error.message}`,
      metadata: { error: error.name },
    });
    return res.status(500).json({
      message: "Erro ao criar agendamento",
      error: error.message,
    });
  }
});
router.get("/appointments/monthly", auth, async (req, res) => {
  try {
    let { month, year, responsibleId } = req.query; // Usar let para permitir modificação

    if (!month || !year) {
      return res.status(400).json({
        message: "Mês e ano são obrigatórios como parâmetros de consulta.",
      });
    }

    // Garantir que month e year sejam números inteiros válidos
    month = parseInt(month, 10);
    year = parseInt(year, 10);

    // Verificar se a conversão resultou em NaN
    if (isNaN(month) || isNaN(year)) {
      return res.status(400).json({
        message: "Mês e ano devem ser valores numéricos válidos.",
      });
    }

    const startOfMonth = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
    const startOfNextMonth = new Date(
      Date.UTC(month === 12 ? year + 1 : year, month === 12 ? 0 : month, 1, 0, 0, 0, 0),
    );

    const where = {
      usersId: req.user.establishment,
      date: {
        [Op.gte]: startOfMonth,
        [Op.lt]: startOfNextMonth,
      },
    };

    if (responsibleId) {
      where.responsibleId = responsibleId;
    }

    const appointments = await Appointment.findAll({
      where,
      include: [
        {
          model: Pets,
          as: "Pet",
        },
        {
          model: Custumers,
          as: "Custumer",
        },
        {
          model: Services,
          as: "Service",
        },
        {
          model: Users,
          as: "responsible",
        },
        {
          model: Finance,
          as: "finance",
        },
      ],
      order: [
        ["date", "ASC"],
        ["time", "ASC"],
      ],
    });
    const hydratedAppointments = await hydrateAppointmentsWithFinancialDetails(
      appointments,
      req.user.establishment,
      { includePackageContext: true },
    );

    // Calcular dados agregados
    let quantidadePacientesAtendidos = new Set();
    let quantidadeAgendamentosClinica = 0;
    let quantidadeAgendamentosEstetica = 0;
    let quantidadeAgendamentosInternacao = 0;
    let quantidadeServicos = 0;
    let totalFaturado = 0;

    hydratedAppointments.forEach((appointment) => {
      quantidadePacientesAtendidos.add(appointment.customerId);
      const summary = appointment.summary || {};
      const normalizedType = String(appointment.type || "").trim().toLowerCase();

      if (normalizedType === "clinica") {
        quantidadeAgendamentosClinica++;
      } else if (normalizedType === "estetica") {
        quantidadeAgendamentosEstetica++;
      } else if (normalizedType === "internacao") {
        quantidadeAgendamentosInternacao++;
      }
      quantidadeServicos += Math.max(
        Number(summary?.servicesCount || 0) || 0,
        Number(summary?.itemCount || 0) || 0,
        1,
      );
      totalFaturado += Number(summary?.paid || appointment?.finance?.amount || 0) || 0;
    });

    const dadosAgregados = {
      quantidadePacientesAtendidos: quantidadePacientesAtendidos.size,
      quantidadeAgendamentosClinica,
      quantidadeAgendamentosEstetica,
      quantidadeAgendamentosInternacao,
      quantidadeServicos,
      totalFaturado: totalFaturado.toFixed(2),
    };

    return res.status(200).json({
      message: "Agendamentos e dados mensais encontrados com sucesso.",
      data: {
        appointments: hydratedAppointments,
        dadosAgregados,
      },
    });
  } catch (error) {
    console.error("Erro ao buscar agendamentos e dados mensais:", error);
    return res.status(500).json({
      message: "Erro ao buscar agendamentos e dados mensais",
      error: error.message,
    });
  }
});
// Listar agendamentos
router.get("/appointments", auth, async (req, res) => {
  try {
    const { date, startDate, endDate, status, type } = req.query;
    const useHydratedResponse = String(req.query?.hydrated || "") === "1";
    const includePackageContext = String(req.query?.packageContext || "") === "1";

    const where = {
      usersId: req.user.establishment,
    };

    if (date) {
      where.date = date;
    } else if (startDate && endDate) {
      where.date = {
        [Op.gte]: startDate,
        [Op.lte]: endDate,
      };
    }
    if (status) {
      where.status = status;
    }
    const requestedAgendaType = type;
    if (type && !["estetica", "clinica"].includes(normalizeAgendaTypeText(type))) {
      where.type = type;
    }

    const appointments = await Appointment.findAll({
      where,
      include: [
        {
          model: Pets,
          as: "Pet",
        },
        {
          model: Custumers,
          as: "Custumer",
        },
        {
          model: Services,
          as: "Service",
        },
        {
          model: Users,
          as: "responsible",
        },
        {
          model: Finance,
          as: "finance",
        },
      ],
      order: [
        ["date", "ASC"],
        ["time", "ASC"],
      ],
    });

    // Buscar informações adicionais para cada agendamento
    let appointmentsWithDetails = [];

    if (useHydratedResponse) {
      appointmentsWithDetails = await hydrateAppointmentsWithFinancialDetails(
        appointments,
        req.user.establishment,
        { includePackageContext },
      );
    } else {
      appointmentsWithDetails = await Promise.all(
      appointments.map(async (appointment) => {
        const pet = await Pets.findByPk(appointment.petId);
        const customer = await Custumers.findByPk(appointment.customerId);
        const service = await Services.findByPk(appointment.serviceId);
        const responsible = await Users.findByPk(appointment.responsibleId);
        let finance = await Finance.findByPk(appointment.financeId);
        const driver = await Drivers.findByPk(appointment.driverId);

        // Buscar vendas relacionadas ao agendamento
        const sales = await Sales.findAll({
          where: { appointmentId: appointment.id },
        });

        // Para cada venda, buscar seus itens e status financeiro
        const salesWithItems = await Promise.all(
          sales.map(async (sale) => {
            const saleItems = await SaleItems.findAll({
              where: { saleId: sale.id },
            });

            // Para cada item, buscar informações do produto
            const itemsWithProducts = await Promise.all(
              saleItems.map(async (item) => {
                const product = await Products.findByPk(item.productId);
                return {
                  ...item.dataValues,
                  product: product,
                };
              }),
            );

            // Buscar o registro financeiro da venda
            const saleFinance = await Finance.findOne({
              where: { reference: sale.id },
            });

            return {
              ...sale.dataValues,
              saleItems: itemsWithProducts,
              status: saleFinance?.status || "pendente",
            };
          }),
        );

        let totalAmount = Number(service?.price || 0);
        let secondaryService = null;
        let tertiaryService = null;

        if (appointment.secondaryServiceId) {
          secondaryService = await Services.findByPk(
            appointment.secondaryServiceId,
          );
          totalAmount += Number(secondaryService?.price || 0);
        }

        if (appointment.tertiaryServiceId) {
          tertiaryService = await Services.findByPk(
            appointment.tertiaryServiceId,
          );
          totalAmount += Number(tertiaryService?.price || 0);
        }

        // Se não houver transação financeira, criar uma
        if (false && !finance) {
          const newFinance = await Finance.create({
            type: "entrada",
            description: `Agendamento - ${service?.name} - ${pet?.name}`,
            amount: totalAmount,
            date: new Date(appointment.date),
            dueDate: new Date(appointment.date),
            category: "Serviços",
            subCategory: appointment.type,
            expenseType: "variavel",
            frequency: "unico",
            paymentMethod: "Pendente",
            status: "pendente",
            reference: "appointment",
            createdBy: req.user.id,
            usersId: req.user.establishment,
          });

          // Atualizar o financeId no agendamento
          await Appointment.update(
            { financeId: newFinance.id },
            { where: { id: appointment.id } },
          );

          finance = newFinance;
        }
        // Se houver transação mas o valor estiver diferente, atualizar
        else if (false && finance.amount !== totalAmount) {
          await Finance.update(
            { amount: totalAmount },
            { where: { id: finance.id } },
          );
          finance.amount = totalAmount;
        }

        return {
          ...appointment.dataValues,
          Pet: pet,
          Custumer: customer,
          Service: service,
          responsible: responsible,
          finance: finance,
          driver: driver,
          secondaryService,
          tertiaryService,
          totalAmount,
          sales: salesWithItems,
        };
      }),
    );
    }

    const filteredAppointments = appointmentsWithDetails.filter((appointment) =>
      matchesRequestedAgendaType(appointment, requestedAgendaType),
    );

    return res.json({
      message: "Agendamentos encontrados com sucesso",
      data: filteredAppointments,
    });
  } catch (error) {
    console.error("Erro ao buscar agendamentos:", error?.stack || error);
    const underlying = error?.original?.message || error?.parent?.message || error?.message || "";
    return res.status(500).json({
      message: underlying
        ? `Erro ao buscar agendamentos: ${underlying}`
        : "Erro ao buscar agendamentos",
      error: underlying || error?.message || "",
    });
  }
});
// Atribuir motorista ao agendamento
router.patch("/appointments/:id/driver/:driverId", auth, async (req, res) => {
  try {
    const { id, driverId } = req.params;

    // Buscar o agendamento
    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!appointment) {
      return res.status(404).json({
        message: "Agendamento não encontrado",
      });
    }

    // Se driverId for null, limpa o motorista do agendamento
    if (driverId == "null") {
      await appointment.update({ driverId: null });
      return res.status(200).json({
        message: "Motorista removido com sucesso",
        data: {
          appointmentId: id,
          driverId: null,
        },
      });
    }

    // Verificar se o motorista existe e pertence ao estabelecimento
    const driver = await Drivers.findOne({
      where: {
        id: driverId,
        usersId: req.user.establishment,
      },
    });

    if (!driver) {
      return res.status(404).json({
        message: "Motorista não encontrado",
      });
    }

    // Atualizar o agendamento com o motorista
    await appointment.update({ driverId });

    return res.status(200).json({
      message: "Motorista atribuído com sucesso",
      data: {
        appointmentId: id,
        driverId,
      },
    });
  } catch (error) {
    console.error("Erro ao atribuir motorista:", error);
    return res.status(500).json({
      message: "Erro ao atribuir motorista",
      error: error.message,
    });
  }
});

// Atualizar status do agendamento
router.patch("/appointments/:id/status", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
      include: [
        {
          model: Services,
          attributes: ["name", "price"],
        },
        {
          model: Custumers,
          attributes: ["name"],
        },
      ],
    });

    if (!appointment) {
      return res.status(404).json({ message: "Agendamento não encontrado" });
    }

    await appointment.update({ status });

    // AUTOMATICO: ao marcar como entregue/concluido/atendido/pronto, confirma
    // as parcelas pendentes que tem forma de pagamento + valor registrados
    // (substitui o antigo botao manual "Recalcular pagamentos"). Nunca confirma
    // parcela sem forma de pagamento (fiado continua pendente). Roda em try/catch
    // para nunca quebrar a atualizacao de status.
    const normalizedStatus = String(status || "").trim().toLowerCase();
    if (DELIVERED_APPOINTMENT_STATUSES.includes(normalizedStatus)) {
      try {
        await repairDeliveredAppointmentPayments(req.user.establishment, {
          appointmentId: id,
        });
      } catch (repairError) {
        console.error("Erro ao confirmar pagamentos do agendamento entregue:", id, repairError);
      }
    }

    return res.status(200).json({
      message: "Status do agendamento atualizado com sucesso",
      data: appointment,
    });
  } catch (error) {
    console.error("Erro ao atualizar status do agendamento:", error);
    return res.status(500).json({
      message: "Erro ao atualizar status do agendamento",
      error: error.message,
    });
  }
});

// Cria ou atualiza um link curto e seguro para a lista do motorista.
router.post("/appointments/driver-checklist/shares", auth, async (req, res) => {
  try {
    const date = String(req.body?.date || "").slice(0, 10);
    const requestedRows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const requestedIds = [...new Set(requestedRows.map((row) => String(row?.id || "")).filter(Boolean))];

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !requestedIds.length) {
      return res.status(400).json({ message: "Informe a data e os agendamentos da lista do motorista." });
    }

    const appointments = await Appointment.findAll({
      attributes: ["id", "date"],
      where: {
        id: { [Op.in]: requestedIds },
        usersId: req.user.establishment,
      },
    });
    const allowedIds = new Set(
      appointments
        .filter((appointment) => getDriverChecklistDateKey(appointment.date) === date)
        .map((appointment) => String(appointment.id)),
    );
    const rows = sanitizeDriverChecklistRows(requestedRows, allowedIds);
    if (!rows.length) {
      return res.status(400).json({ message: "Nenhum agendamento valido foi encontrado para essa data." });
    }

    const expiresAt = new Date(`${date}T23:59:59.999Z`);
    expiresAt.setUTCDate(expiresAt.getUTCDate() + 30);
    let share = await DriverChecklistShare.findOne({
      where: {
        usersId: req.user.establishment,
        date,
        expiresAt: { [Op.gt]: new Date() },
      },
      order: [["updatedAt", "DESC"]],
    });

    if (share) {
      await share.update({ rows, expiresAt });
    } else {
      share = await DriverChecklistShare.create({
        token: crypto.randomBytes(8).toString("base64url"),
        usersId: req.user.establishment,
        date,
        rows,
        expiresAt,
      });
    }

    return res.status(200).json({
      data: { token: share.token, date: share.date, expiresAt: share.expiresAt },
    });
  } catch (error) {
    console.error("Erro ao criar link curto do motorista:", error);
    return res.status(500).json({ message: "Nao foi possivel criar o link do motorista." });
  }
});

router.get("/appointments/driver-checklist/shares/:token", async (req, res) => {
  try {
    const checklist = await resolveDriverChecklistToken(req.params.token);
    if (!checklist) {
      return res.status(404).json({ message: "Link do motorista invalido ou expirado." });
    }
    return res.status(200).json({ data: checklist });
  } catch (error) {
    console.error("Erro ao abrir link curto do motorista:", error);
    return res.status(500).json({ message: "Nao foi possivel abrir a lista do motorista." });
  }
});

// Marcar servico do motorista como realizado pelo link compartilhado
router.patch("/appointments/driver-checklist/:id/ok", async (req, res) => {
  try {
    return await updateSharedDriverChecklistStatus(req, res, "Realizado");
  } catch (error) {
    console.error("Erro ao marcar servico do motorista:", error);
    return res.status(500).json({
      message: "Erro ao marcar servico do motorista",
      error: error.message,
    });
  }
});

router.patch("/appointments/driver-checklist/:id/status", async (req, res) => {
  try {
    const nextStatus = String(req.body?.status || "").trim();
    return await updateSharedDriverChecklistStatus(req, res, nextStatus);
  } catch (error) {
    console.error("Erro ao atualizar status compartilhado do motorista:", error);
    return res.status(500).json({
      message: "Erro ao atualizar status compartilhado do motorista",
      error: error.message,
    });
  }
});

// Atualizar status do motorista
router.patch("/appointments/:id/driver-status", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    // Validar se o status foi fornecido
    if (!status) {
      return res.status(400).json({
        message: "Status é obrigatório",
      });
    }

    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });
    if (!appointment) {
      return res.status(404).json({
        message: "Agendamento não encontrado",
      });
    }

    // Validar se o status é válido
    if (!["Buscar pet", "Entregar pet", "Sem status", "Realizado"].includes(status)) {
      return res.status(400).json({
        message: 'Status invalido. Use "Buscar pet", "Entregar pet", "Realizado" ou "Sem status"',
      });
    }

    await appointment.update({ driver_status: status });

    // So envia mensagem para acoes de rota; OK/Realizado apenas atualiza a lista.
    if (["Buscar pet", "Entregar pet"].includes(status)) {
      try {
        await mensagemMotorista(id, status);
        return res.status(200).json({
          message: "Status do motorista atualizado com sucesso",
          data: appointment,
        });
      } catch (messageError) {
        console.error("Erro ao enviar mensagem:", messageError);
        // Ainda retorna sucesso na atualização, mas loga o erro da mensagem
        return res.status(200).json({
          message: "Status atualizado, mas houve um erro ao enviar a mensagem",
          data: appointment,
          messageError: messageError.message,
        });
      }
    }

    // Retorna sucesso sem tentar enviar mensagem para OK/Realizado ou Sem status.
    return res.status(200).json({
      message: "Status do motorista atualizado com sucesso",
      data: appointment,
    });
  } catch (error) {
    console.error("Erro ao atualizar status do motorista:", error);
    return res.status(500).json({
      message: "Erro ao atualizar status do motorista",
      error: error.message,
    });
  }
});

// Atualizar agendamento
router.put("/appointments/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      customerId,
      petId,
      serviceId,
      type,
      responsibleId,
      sellerName,
      date,
      time,
      observation,
      status,
      instagram,
      facebook,
      whatsapp,
      tiktok,
      secondaryServiceId,
      tertiaryServiceId,
      skipFinance,
      packageGroupId,
      package: isPackage,
      packageNumber,
      packageMax,
      allowDuplicate,
    } = req.body;

    console.log("PUT /appointments/:id - Request Params:", req.params);
    console.log("PUT /appointments/:id - Request Body:", req.body);

    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!appointment) {
      return res.status(404).json({ message: "Agendamento nao encontrado" });
    }

    if (!allowDuplicate) {
      const duplicate = await findAppointmentDuplicate({
        establishmentId: req.user.establishment,
        petId: petId || appointment.petId,
        serviceId: serviceId || appointment.serviceId,
        date: date || appointment.date,
        time: time || appointment.time,
        excludeId: appointment.id,
        packageGroupId: packageGroupId !== undefined ? packageGroupId : appointment.packageGroupId,
        packageNumber: packageNumber !== undefined ? packageNumber : appointment.packageNumber,
      });
      if (duplicate) return duplicateAppointmentResponse(res, duplicate);
    }

    const linkedFinance = appointment.financeId
      ? await Finance.findByPk(appointment.financeId)
      : null;
    const [appointmentItemsCount, appointmentPaymentsCount] = await Promise.all([
      AppointmentItem.count({
        where: {
          appointmentId: appointment.id,
          usersId: req.user.establishment,
        },
      }),
      AppointmentPayment.count({
        where: {
          appointmentId: appointment.id,
          usersId: req.user.establishment,
        },
      }),
    ]);
    const hasComandaData =
      appointmentItemsCount > 0 ||
      appointmentPaymentsCount > 0 ||
      isComandaManagedFinanceReference(linkedFinance?.reference);

    const resolvedServiceId = serviceId || appointment.serviceId;
    const mainService = await Services.findOne({
      where: {
        id: resolvedServiceId,
        establishment: req.user.establishment,
      },
    });

    // Só recalcula o valor se o serviço foi REALMENTE alterado (ID diferente do existente).
    // O frontend sempre envia serviceId, então comparamos com o valor persistido no banco.
    const serviceChanged =
      serviceId !== undefined && String(serviceId) !== String(appointment.serviceId || "");
    const secondaryChanged =
      secondaryServiceId !== undefined &&
      String(secondaryServiceId || "") !== String(appointment.secondaryServiceId || "");
    const tertiaryChanged =
      tertiaryServiceId !== undefined &&
      String(tertiaryServiceId || "") !== String(appointment.tertiaryServiceId || "");
    const shouldRecalculateAmount = serviceChanged || secondaryChanged || tertiaryChanged;

    let totalAmount;

    if (shouldRecalculateAmount || !linkedFinance) {
      totalAmount = Number(mainService?.price || 0);

      if (secondaryServiceId) {
        const secondaryService = await Services.findOne({
          where: {
            id: secondaryServiceId,
            establishment: req.user.establishment,
          },
        });
        if (secondaryService) {
          totalAmount += Number(secondaryService.price || 0);
        }
      }

      if (tertiaryServiceId) {
        const tertiaryService = await Services.findOne({
          where: {
            id: tertiaryServiceId,
            establishment: req.user.establishment,
          },
        });
        if (tertiaryService) {
          totalAmount += Number(tertiaryService.price || 0);
        }
      }
    } else {
      totalAmount = Number(linkedFinance.amount || 0);
    }

    const financePet = await Pets.findByPk(petId || appointment.petId);
    const financeDescription = `Agendamento - ${mainService?.name || "Serviço"} - ${financePet?.name || "Pet"}`;

    const updateData = {
      customerId: customerId || appointment.customerId,
      petId: petId || appointment.petId,
      responsibleId:
        responsibleId !== undefined ? responsibleId : appointment.responsibleId,
      sellerName:
        sellerName !== undefined ? sellerName : appointment.sellerName,
      date: date || appointment.date,
      time: time || appointment.time,
      observation:
        observation !== undefined ? observation : appointment.observation,
      status: status || appointment.status,
      type: type || appointment.type,
      instagram: instagram !== undefined ? instagram : appointment.instagram,
      facebook: facebook !== undefined ? facebook : appointment.facebook,
      whatsapp: whatsapp !== undefined ? whatsapp : appointment.whatsapp,
      tiktok: tiktok !== undefined ? tiktok : appointment.tiktok,
      serviceId: resolvedServiceId,
      secondaryServiceId:
        secondaryServiceId !== undefined
          ? secondaryServiceId
          : appointment.secondaryServiceId,
      tertiaryServiceId:
        tertiaryServiceId !== undefined
          ? tertiaryServiceId
          : appointment.tertiaryServiceId,
      package:
        isPackage !== undefined
          ? Boolean(isPackage)
          : Number(packageMax || appointment.packageMax || 0) > 1 || Boolean(appointment.package),
      packageNumber:
        packageNumber !== undefined
          ? (packageNumber === null || String(packageNumber).trim() === "" ? null : Number(packageNumber))
          : appointment.packageNumber,
      packageMax:
        packageMax !== undefined
          ? (packageMax === null || String(packageMax).trim() === "" ? null : Number(packageMax))
          : appointment.packageMax,
      packageGroupId:
        packageGroupId !== undefined ? packageGroupId : appointment.packageGroupId,
    };

    console.log("PUT /appointments/:id - Update Data:", updateData);

    await Appointment.update(updateData, {
      where: { id: appointment.id },
    });

    if (hasComandaData) {
      await syncAppointmentFinance(appointment.id);
    } else if (skipFinance) {
      if (linkedFinance) {
        await linkedFinance.destroy();
      }
      await appointment.update({ financeId: null });
    } else if (appointment.financeId && linkedFinance) {
      await linkedFinance.update({
        ...buildAppointmentFinancePayload({
          description: financeDescription,
          totalAmount,
          date: date || appointment.date,
          type: type || appointment.type,
          observation:
            observation !== undefined ? observation : appointment.observation,
          userId: req.user.id,
          establishmentId: req.user.establishment,
        }),
      });
    } else if (!skipFinance) {
      const finance = await Finance.create(
        buildAppointmentFinancePayload({
          description: financeDescription,
          totalAmount,
          date: date || appointment.date,
          type: type || appointment.type,
          observation:
            observation !== undefined ? observation : appointment.observation,
          userId: req.user.id,
          establishmentId: req.user.establishment,
        }),
      );
      await appointment.update({ financeId: finance.id });
    }

    const updatedAppointment = await Appointment.findByPk(id);
    const pet = await Pets.findByPk(updatedAppointment.petId);
    const customer = await Custumers.findByPk(updatedAppointment.customerId);
    const service = await Services.findByPk(updatedAppointment.serviceId);
    const responsible = await Users.findByPk(updatedAppointment.responsibleId);
    const finance = await Finance.findByPk(updatedAppointment.financeId);

    let secondaryService = null;
    let tertiaryService = null;

    if (updatedAppointment.secondaryServiceId) {
      secondaryService = await Services.findByPk(
        updatedAppointment.secondaryServiceId,
      );
    }

    if (updatedAppointment.tertiaryServiceId) {
      tertiaryService = await Services.findByPk(
        updatedAppointment.tertiaryServiceId,
      );
    }

    const appointmentWithDetails = {
      ...updatedAppointment.dataValues,
      Pet: pet,
      Custumer: customer,
      Service: service,
      responsible,
      finance,
      secondaryService,
      tertiaryService,
      totalAmount,
    };

    console.log("PUT /appointments/:id - Response Data:", appointmentWithDetails);

    logActivity({
      req,
      modulo: "agenda",
      acao: "appointment_updated",
      descricao: `Agendamento editado`,
      entidadeTipo: "appointment",
      entidadeId: updatedAppointment.id,
      metadata: {
        date: updatedAppointment.date,
        hour: updatedAppointment.hour,
        status: updatedAppointment.status,
      },
    });

    return res.status(200).json({
      message: "Agendamento atualizado com sucesso",
      data: appointmentWithDetails,
    });
  } catch (error) {
    console.error("Erro ao atualizar agendamento:", error);
    console.error("PUT /appointments/:id - Error Details:", error);
    logActivity({
      req,
      modulo: "agenda",
      acao: "save_error",
      descricao: `Erro ao atualizar agendamento: ${error.message}`,
      metadata: { error: error.name, appointmentId: req.params?.id },
    });
    return res.status(500).json({
      message: "Erro ao atualizar agendamento",
      error: error.message,
    });
  }
});

// Buscar agendamentos por cliente
router.get("/appointments/customer/:customerId", auth, async (req, res) => {
  try {
    const { customerId } = req.params;
    const usersId = req.user.establishment || req.user.id;

    const appointments = await Appointment.findAll({
      where: {
        usersId,
        customerId,
      },
      include: [
        {
          model: Pets,
          attributes: ["name", "species", "breed"],
        },
        {
          model: Services,
          attributes: ["name", "price"],
        },
        {
          model: Users,
          as: "responsible",
          attributes: ["name"],
        },
      ],
      order: [
        ["date", "DESC"],
        ["time", "ASC"],
      ],
    });

    return res.status(200).json({
      message: "Agendamentos encontrados com sucesso",
      data: appointments,
    });
  } catch (error) {
    console.error("Erro ao buscar agendamentos do cliente:", error);
    return res.status(500).json({
      message: "Erro ao buscar agendamentos do cliente",
      error: error.message,
    });
  }
});

// Excluir agendamento
router.delete("/appointments/:id", auth, async (req, res) => {
  let t;

  try {
    const { id } = req.params;

    // Busca o agendamento
    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!appointment) {
      return res.status(404).json({
        message: "Agendamento não encontrado",
      });
    }

    t = await sequelize.transaction();

    // Busca todas as vendas relacionadas ao agendamento
    const sales = await Sales.findAll({
      where: {
        appointmentId: id,
        usersId: req.user.establishment,
      },
      transaction: t,
    });
    const appointmentPayments = await AppointmentPayment.findAll({
      where: {
        appointmentId: id,
        usersId: req.user.establishment,
      },
      transaction: t,
    });
    const paymentFinanceIds = appointmentPayments
      .map((payment) => payment.financeId)
      .filter(Boolean);

    // Para cada venda, exclui os itens e a transação financeira relacionada
    for (const sale of sales) {
      // Exclui os itens da venda
      await SaleItems.destroy({
        where: {
          saleId: sale.id,
          usersId: req.user.establishment,
        },
        transaction: t,
      });

      // Exclui a transação financeira relacionada à venda
      await Finance.destroy({
        where: {
          reference: sale.id,
          category: "Vendas",
          usersId: req.user.establishment,
        },
        transaction: t,
      });

      // Exclui a venda
      await sale.destroy({ transaction: t });
    }

    // Exclui a transação financeira do agendamento
    await AppointmentStatusHistory.destroy({
      where: {
        appointmentId: id,
        usersId: req.user.establishment,
      },
      transaction: t,
    });

    await AppointmentItem.destroy({
      where: {
        appointmentId: id,
        usersId: req.user.establishment,
      },
      transaction: t,
    });

    await AppointmentPayment.destroy({
      where: {
        appointmentId: id,
        usersId: req.user.establishment,
      },
      transaction: t,
    });

    const financeFilters = [
      { reference: `appointment_balance:${id}` },
      { reference: `appointment_free:${id}` },
    ];
    if (appointment.financeId) {
      financeFilters.push({ id: appointment.financeId });
    }
    if (paymentFinanceIds.length > 0) {
      financeFilters.push({
        id: {
          [Op.in]: paymentFinanceIds,
        },
      });
    }

    await Finance.destroy({
      where: {
        usersId: req.user.establishment,
        [Op.or]: financeFilters,
      },
      transaction: t,
    });

    const deletedAppointmentId = appointment.id;
    const deletedDate = appointment.date;

    // Finalmente, exclui o agendamento
    await appointment.destroy({ transaction: t });

    await t.commit();

    logActivity({
      req,
      modulo: "agenda",
      acao: "appointment_deleted",
      descricao: `Agendamento excluído`,
      entidadeTipo: "appointment",
      entidadeId: deletedAppointmentId,
      metadata: { date: deletedDate },
    });

    return res.status(200).json({
      message: "Agendamento excluído com sucesso",
    });
  } catch (error) {
    if (t) {
      await t.rollback();
    }
    console.error("Erro ao excluir agendamento:", error);
    return res.status(500).json({
      message: "Erro ao excluir agendamento",
      error: error.message,
    });
  }
});
// Criar pacote de agendamentos
router.post("/appointments/package", auth, async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const {
      customerId,
      petId,
      serviceId,
      secondaryServiceId,
      tertiaryServiceId,
      dates,
      observation,
      responsibleId,
      sellerName,
      type,
      packageGroupId: requestedPackageGroupId,
      allowDuplicate,
    } = req.body;
    const packageGroupId =
      String(requestedPackageGroupId || "").trim() || `pkg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    const resolvePackageOccurrenceStaff = (occurrence, occurrenceIndex) => {
      const explicitResponsibleId = String(occurrence?.responsibleId || "").trim();
      const explicitSellerName = String(occurrence?.sellerName || "").trim();

      if (explicitResponsibleId || explicitSellerName) {
        return {
          responsibleId: explicitResponsibleId || null,
          sellerName: explicitSellerName || null,
        };
      }

      if (occurrenceIndex === 0) {
        return {
          responsibleId: responsibleId || null,
          sellerName: sellerName || null,
        };
      }

      return {
        responsibleId: null,
        sellerName: null,
      };
    };

    // Validação dos dados
    const requiredFields = {
      customerId,
      petId,
      serviceId,
      dates,
      type,
    };

    const invalidFields = [];

    for (const [field, value] of Object.entries(requiredFields)) {
      if (!value) {
        invalidFields.push(field);
      }
    }

    if (!Array.isArray(dates) || dates.length === 0) {
      invalidFields.push("dates (deve ser um array não vazio)");
    }

    if (invalidFields.length > 0) {
      await transaction.rollback();
      return res.status(400).json({
        message: "Dados inválidos",
        invalidFields: invalidFields,
      });
    }

    // Buscar cliente e pet para mensagem
    const customer = await Custumers.findOne({
      where: {
        id: customerId,
        usersId: req.user.establishment,
      },
      transaction,
    });

    if (!customer) {
      await transaction.rollback();
      return res.status(404).json({ message: "Cliente não encontrado" });
    }

    const pet = await Pets.findOne({
      where: {
        id: petId,
        usersId: req.user.establishment,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!pet) {
      await transaction.rollback();
      return res.status(404).json({ message: "Pet não encontrado" });
    }

    if (!allowDuplicate) {
      const requestedSlots = new Set();
      for (const [index, occurrence] of dates.entries()) {
        const date = String(occurrence?.date || "").slice(0, 10);
        const time = String(occurrence?.time || "").slice(0, 5);
        const slotKey = `${date}|${time}`;
        if (requestedSlots.has(slotKey)) {
          await transaction.rollback();
          return res.status(409).json({
            code: "APPOINTMENT_DUPLICATE_CONFIRMATION_REQUIRED",
            message: "O pacote contém mais de um agendamento do mesmo pet, serviço, data e horário.",
            data: { date, time },
          });
        }
        requestedSlots.add(slotKey);

        const duplicate = await findAppointmentDuplicate({
          establishmentId: req.user.establishment,
          petId,
          serviceId,
          date,
          time,
          packageGroupId,
          packageNumber: index + 1,
          transaction,
        });
        if (duplicate) {
          await transaction.rollback();
          return duplicateAppointmentResponse(res, duplicate);
        }
      }
    }

    // Buscar serviço para mensagem
    const service = await Services.findOne({
      where: {
        id: serviceId,
        establishment: req.user.establishment,
      },
      transaction,
    });

    if (!service) {
      await transaction.rollback();
      return res.status(404).json({ message: "Serviço não encontrado" });
    }

    // Array para armazenar todos os agendamentos criados
    const createdAppointments = [];

    // Ordenar as datas em ordem cronológica
    const sortedDates = [...dates].sort((a, b) => {
      const dateA = new Date(`${a.date} ${a.time}`);
      const dateB = new Date(`${b.date} ${b.time}`);
      return dateA - dateB;
    });

    const totalAppointments = sortedDates.length;

    // Criar um agendamento para cada data/horário
    for (let i = 0; i < sortedDates.length; i++) {
      const occurrence = sortedDates[i];
      const { date, time } = occurrence;
      const occurrenceStaff = resolvePackageOccurrenceStaff(occurrence, i);
      const occurrenceResponsibleId = occurrenceStaff.responsibleId;
      const occurrenceSellerName = occurrenceStaff.sellerName;

      // Validar formato de data e hora
      if (!date || !time) {
        await transaction.rollback();
        return res.status(400).json({
          message: "Cada agendamento deve conter data e horário",
        });
      }

      // Verificar disponibilidade do horário apenas se houver responsibleId
      if (occurrenceResponsibleId) {
        const existingAppointment = await Appointment.findOne({
          where: {
            date,
            time,
            responsibleId: occurrenceResponsibleId,
            type,
            status: {
              [Op.notIn]: ["cancelado", "concluido"],
            },
          },
          transaction,
        });

        if (existingAppointment) {
          await transaction.rollback();
          return res.status(400).json({
            message: `Horário ${time} do dia ${date} já está ocupado para este profissional`,
          });
        }
      }

      // Criar o agendamento
      const newAppointment = await Appointment.create({
        customerId,
        petId,
        serviceId,
        secondaryServiceId,
        tertiaryServiceId,
        responsibleId: occurrenceResponsibleId,
        sellerName: occurrenceSellerName,
        type,
        date,
        time,
        observation: observation || "",
        status: "agendado",
        usersId: req.user.establishment,
        package: true,
        packageNumber: i + 1,
        packageMax: totalAppointments,
        packageGroupId,
      }, { transaction });

      // Calcula o valor total do agendamento
      let totalAmount = Number(service.price || 0);

      // Adiciona valores de serviços secundários e terciários se existirem
      if (secondaryServiceId) {
        const secondaryService = await Services.findOne({
          where: {
            id: secondaryServiceId,
            establishment: req.user.establishment,
          },
          transaction,
        });
        if (secondaryService) {
          totalAmount += Number(secondaryService.price || 0);
        }
      }

      if (tertiaryServiceId) {
        const tertiaryService = await Services.findOne({
          where: {
            id: tertiaryServiceId,
            establishment: req.user.establishment,
          },
          transaction,
        });
        if (tertiaryService) {
          totalAmount += Number(tertiaryService.price || 0);
        }
      }

      // Cria a transação financeira
      const finance = await Finance.create({
        type: "entrada",
        description: `Agendamento em Pacote (${i + 1}/${totalAppointments}) - ${service.name} - ${pet.name}`,
        amount: totalAmount,
        date: new Date(date),
        dueDate: new Date(date),
        category: "Serviços",
        subCategory: type,
        expenseType: "variavel",
        frequency: "unico",
        paymentMethod: "Pendente",
        status: "pendente",
        reference: "appointment",
        notes: observation,
        createdBy: req.user.id,
        usersId: req.user.establishment,
      }, { transaction });

      // Atualiza o agendamento com o ID da finança
      await newAppointment.update({ financeId: finance.id }, { transaction });

      createdAppointments.push(newAppointment);
    }

    await transaction.commit();

    // Enviar mensagem WhatsApp para o cliente
    if (customer.phone) {
      try {
        await mensagemPacotinho(createdAppointments.map((app) => app.id));
      } catch (notifyError) {
        console.error(
          "Erro ao enviar mensagem de confirmação do pacote:",
          notifyError,
        );
      }
    }

    return res.status(201).json({
      message: "Pacote de agendamentos criado com sucesso",
      data: createdAppointments,
    });
  } catch (error) {
    if (!transaction.finished) {
      await transaction.rollback();
    }
    console.error("Erro ao criar pacote de agendamentos:", error);
    return res.status(500).json({
      message: "Erro ao criar pacote de agendamentos",
      error: error.message,
    });
  }
});

//Fila de agendamento geral
// Retorna: encaixes manuais (queue:true) + todos os agendamentos do dia
// das agendas estetica e clinica, ordenados por horario.
router.get("/appointments/queue/geral/true", auth, async (req, res) => {
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

  const appointments = await Appointment.findAll({
    where: {
      usersId: req.user.establishment,
      [Op.or]: [
        { queue: true },
        {
          date: todayStr,
          type: { [Op.in]: ["estetica", "clinica"] },
        },
      ],
    },
    include: [
      {
        model: Pets,
        as: "Pet",
      },
      {
        model: Custumers,
        as: "Custumer",
      },
      {
        model: Services,
        as: "Service",
      },
      {
        model: Users,
        as: "responsible",
      },
    ],
    order: [
      ["queueTime", "ASC"],
      ["date", "ASC"],
      ["time", "ASC"],
    ],
  });
  return res.status(200).json({ data: appointments });
});
//Fila de agendamento geral
router.get("/appointments/queue/geral/false", auth, async (req, res) => {
  const appointments = await Appointment.findAll({
    where: {
      queue: false,
      usersId: req.user.establishment,
    },
    include: [
      {
        model: Pets,
        as: "Pet",
      },
      {
        model: Custumers,
        as: "Custumer",
      },
      {
        model: Services,
        as: "Service",
      },
    ],
    order: [["queueTime", "ASC"]],
  });
  return res.status(200).json({ data: appointments });
});

// Reordenar a fila manualmente. Recebe { orderedIds: [...] } e atribui um
// queueTime sequencial (base = agora, incrementando segundos) para cada id,
// marcando-os como queue:true para fixar a ordem definida pelo usuario.
router.patch("/appointments/queue/reorder", auth, async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const orderedIds = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds : [];
    if (!orderedIds.length) {
      await transaction.rollback();
      return res.status(400).json({ message: "orderedIds e obrigatorio" });
    }

    const baseTime = Date.now();
    for (let index = 0; index < orderedIds.length; index += 1) {
      const id = orderedIds[index];
      if (!id) continue;
      const queueTime = new Date(baseTime + index * 1000);
      await Appointment.update(
        { queue: true, queueTime },
        {
          where: { id, usersId: req.user.establishment },
          transaction,
        },
      );
    }

    await transaction.commit();
    return res.status(200).json({ message: "Fila reordenada com sucesso" });
  } catch (error) {
    if (!transaction.finished) {
      await transaction.rollback();
    }
    console.error("Erro ao reordenar fila:", error);
    return res.status(500).json({
      message: "Erro ao reordenar fila",
      error: error.message,
    });
  }
});

//adicionar na fila geral
router.patch("/appointments/queue/geral/add/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!appointment) {
      return res.status(404).json({ message: "Agendamento não encontrado" });
    }

    // Cria um datetime completo com a data atual
    const now = new Date();
    const queueTime = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      now.getHours(),
      now.getMinutes(),
    );

    await appointment.update({
      queue: true,
      queueTime: queueTime,
      queueInternacao: false, // Garante que não está em outras filas ao mesmo tempo
      queueExame: false,
    });

    return res.status(200).json({
      message: "Agendamento adicionado à fila geral com sucesso",
      data: appointment,
    });
  } catch (error) {
    console.error("Erro ao adicionar à fila geral:", error);
    return res.status(500).json({
      message: "Erro ao adicionar à fila geral",
      error: error.message,
    });
  }
});

//tirar da fila geral
router.patch("/appointments/queue/geral/remove/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!appointment) {
      return res.status(404).json({ message: "Agendamento não encontrado" });
    }

    await appointment.update({
      queue: false,
      queueTime: null, // Limpa o horário da fila
    });

    return res
      .status(200)
      .json({ message: "Agendamento removido da fila geral com sucesso" });
  } catch (error) {
    console.error("Erro ao remover da fila geral:", error);
    return res.status(500).json({
      message: "Erro ao remover da fila geral",
      error: error.message,
    });
  }
});

//Fila de agendamento Internacao
router.get("/appointments/queue/internacao/true", auth, async (req, res) => {
  const appointments = await Appointment.findAll({
    where: {
      queueInternacao: true,
      usersId: req.user.establishment,
    },
    include: [
      {
        model: Pets,
        as: "Pet",
      },
      {
        model: Custumers,
        as: "Custumer",
      },
      {
        model: Services,
        as: "Service",
      },
    ],
    order: [["queueTime", "ASC"]], //Mantém a ordenação por queueTime para consistência
  });
  return res.status(200).json({ data: appointments });
});

//Fila de agendamento Internacao
router.get("/appointments/queue/internacao/false", auth, async (req, res) => {
  const appointments = await Appointment.findAll({
    where: {
      queueInternacao: false,
      usersId: req.user.establishment,
    },
    include: [
      {
        model: Pets,
        as: "Pet",
      },
      {
        model: Custumers,
        as: "Custumer",
      },
      {
        model: Services,
        as: "Service",
      },
    ],
    order: [["queueTime", "ASC"]], //Mantém a ordenação por queueTime para consistência
  });
  return res.status(200).json({ data: appointments });
});

//adicionar na fila de internação
router.patch(
  "/appointments/queue/internacao/add/:id",
  auth,
  async (req, res) => {
    try {
      const { id } = req.params;
      const appointment = await Appointment.findOne({
        where: {
          id,
          usersId: req.user.establishment,
        },
      });

      if (!appointment) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }
      // Cria um datetime completo com a data atual
      const now = new Date();
      const queueTime = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        now.getHours(),
        now.getMinutes(),
      );

      await appointment.update({
        queueInternacao: true,
        queueTime: queueTime,
        queue: false, // Garante que não está em outras filas ao mesmo tempo
        queueExame: false,
      });

      return res.status(200).json({
        message: "Agendamento adicionado à fila de internação com sucesso",
        data: appointment,
      });
    } catch (error) {
      console.error("Erro ao adicionar à fila de internação:", error);
      return res.status(500).json({
        message: "Erro ao adicionar à fila de internação",
        error: error.message,
      });
    }
  },
);

//tirar da fila de internação
router.patch(
  "/appointments/queue/internacao/remove/:id",
  auth,
  async (req, res) => {
    try {
      const { id } = req.params;
      const appointment = await Appointment.findOne({
        where: {
          id,
          usersId: req.user.establishment,
        },
      });

      if (!appointment) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }

      await appointment.update({
        queueInternacao: false,
        queueTime: null, // Limpa o horário da fila
      });

      return res.status(200).json({
        message: "Agendamento removido da fila de internação com sucesso",
      });
    } catch (error) {
      console.error("Erro ao remover da fila de internação:", error);
      return res.status(500).json({
        message: "Erro ao remover da fila de internação",
        error: error.message,
      });
    }
  },
);

//Fila de agendamento Exame
router.get("/appointments/queue/exame/true", auth, async (req, res) => {
  const appointments = await Appointment.findAll({
    where: {
      queueExame: true,
      usersId: req.user.establishment,
    },
    include: [
      {
        model: Pets,
        as: "Pet",
      },
      {
        model: Custumers,
        as: "Custumer",
      },
      {
        model: Services,
        as: "Service",
      },
    ],
    order: [["queueTime", "ASC"]], //Mantém a ordenação por queueTime para consistência
  });
  return res.status(200).json({ data: appointments });
});

//Fila de agendamento Exame
router.get("/appointments/queue/exame/false", auth, async (req, res) => {
  const appointments = await Appointment.findAll({
    where: {
      queueExame: false,
      usersId: req.user.establishment,
    },
    include: [
      {
        model: Pets,
        as: "Pet",
      },
      {
        model: Custumers,
        as: "Custumer",
      },
      {
        model: Services,
        as: "Service",
      },
    ],
    order: [["queueTime", "ASC"]], //Mantém a ordenação por queueTime para consistência
  });
  return res.status(200).json({ data: appointments });
});

//adicionar na fila de exame
router.patch("/appointments/queue/exame/add/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!appointment) {
      return res.status(404).json({ message: "Agendamento não encontrado" });
    }
    // Cria um datetime completo com a data atual
    const now = new Date();
    const queueTime = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      now.getHours(),
      now.getMinutes(),
    );

    await appointment.update({
      queueExame: true,
      queueTime: queueTime,
      queue: false, // Garante que não está em outras filas ao mesmo tempo
      queueInternacao: false,
    });

    return res.status(200).json({
      message: "Agendamento adicionado à fila de exame com sucesso",
      data: appointment,
    });
  } catch (error) {
    console.error("Erro ao adicionar à fila de exame:", error);
    return res.status(500).json({
      message: "Erro ao adicionar à fila de exame",
      error: error.message,
    });
  }
});

//remover da fila de exame
router.patch("/appointments/queue/exame/remove/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const appointment = await Appointment.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!appointment) {
      return res.status(404).json({ message: "Agendamento não encontrado" });
    }

    await appointment.update({
      queueExame: false,
      queueTime: null, // Limpa o horário da fila
    });

    return res
      .status(200)
      .json({ message: "Agendamento removido da fila de exame com sucesso" });
  } catch (error) {
    console.error("Erro ao remover da fila de exame:", error);
    return res.status(500).json({
      message: "Erro ao remover da fila de exame",
      error: error.message,
    });
  }
});
export default router;
