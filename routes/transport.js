import express from "express";
import { Op } from "sequelize";
import auth from "../middlewares/auth.js";
import TransportSettings from "../models/TransportSettings.js";
import LogisticsRegion from "../models/LogisticsRegion.js";
import TransportVehicle from "../models/TransportVehicle.js";
import TransportJob from "../models/TransportJob.js";
import TransportEvent from "../models/TransportEvent.js";
import TransportMessageLog from "../models/TransportMessageLog.js";
import Appointment from "../models/Appointment.js";
import Custumers from "../models/Custumers.js";
import Pets from "../models/Pets.js";
import { classifySmartZone, distanceKm, geocodeAddress, nearestRegion, optimizeNearestNeighbor, summarizeRoute } from "../service/transportGeo.js";
import { sendTransportCustomerMessage } from "../service/transportWhatsapp.js";

const router = express.Router();
const tenant = (req) => req.user.establishment;
const defaultSmartZones = { center: null, address: "", radii: [2, 5, 7, 10], sectorAngles: [0, 45, 90, 135, 180, 225, 270, 315] };
const defaults = { enabled: false, optimizationLevel: "basic", maxRegionDistanceKm: 2, smartZones: defaultSmartZones, smartZonesHistory: [], whatsappEnabled: false, whatsappEvents: { pickup_started: true, delivery_started: true }, messageTemplates: {}, provider: "openstreetmap" };
const numberOrNull = (value) => value === "" || value == null || !Number.isFinite(Number(value)) ? null : Number(value);
const validCoordinate = (lat, lng) => lat != null && lng != null && Number(lat) >= -90 && Number(lat) <= 90 && Number(lng) >= -180 && Number(lng) <= 180;
const dateWindow = (date) => ({ [Op.between]: [new Date(`${date}T00:00:00`), new Date(`${date}T23:59:59.999`)] });
const regionPayload = (body = {}) => ({ code: String(body.code || "").trim().toUpperCase().slice(0, 16), name: String(body.name || "").trim().slice(0, 100), color: /^#[0-9a-f]{6}$/i.test(String(body.color || "")) ? body.color : "#f59e0b", centerLat: numberOrNull(body.centerLat), centerLng: numberOrNull(body.centerLng), radiusKm: Math.max(.1, Math.min(100, Number(body.radiusKm) || 2)), active: body.active !== false });
const activeRegions = (usersId) => LogisticsRegion.findAll({ where: { usersId, active: true } });
async function resolveRegion(usersId, point, maxKm) { return point ? nearestRegion(point, await activeRegions(usersId), maxKm) : null; }
const normalizeAngles = (values) => {
  const list = Array.isArray(values) && values.length === 8 ? values.map((value) => ((Number(value) % 360) + 360) % 360) : defaultSmartZones.sectorAngles;
  const anchor = list[0];
  const relative = list.map((value) => ((value - anchor + 360) % 360)).sort((a, b) => a - b);
  return relative.map((value) => Number(((value + anchor) % 360).toFixed(2)));
};
function sanitizeSmartZones(input = {}) {
  const rawRadii = defaultSmartZones.radii.map((fallback, index) => Number(input.radii?.[index] ?? fallback));
  const radii = rawRadii.reduce((result, value, index) => [...result, Math.max(index ? result[index - 1] + .1 : .1, Math.min(100, Number.isFinite(value) ? value : defaultSmartZones.radii[index]))], []);
  const center = validCoordinate(input.center?.lat, input.center?.lng) ? { lat: Number(input.center.lat), lng: Number(input.center.lng) } : null;
  return { center, address: String(input.address || "").trim().slice(0, 300), radii, sectorAngles: normalizeAngles(input.sectorAngles), updatedAt: new Date().toISOString() };
}
async function reclassifyCustomers(usersId, config) {
  if (!config?.center) return { processed: 0, updated: 0 };
  const customers = await Custumers.findAll({ where: { usersId, latitude: { [Op.ne]: null }, longitude: { [Op.ne]: null } }, attributes: ["id", "latitude", "longitude"] });
  let updated = 0;
  for (let offset = 0; offset < customers.length; offset += 100) {
    const batch = customers.slice(offset, offset + 100);
    await Promise.all(batch.map((customer) => { const result = classifySmartZone({ lat: Number(customer.latitude), lng: Number(customer.longitude) }, config); updated += 1; return customer.update({ logisticsZoneColor: result?.color || null, logisticsSectorCode: result?.sectorCode || null, logisticsDistanceKm: result?.distanceKm == null ? null : Number(result.distanceKm.toFixed(2)) }); }));
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { processed: customers.length, updated };
}

router.get("/transport/settings", auth, async (req, res) => { const row = await TransportSettings.findOne({ where: { usersId: tenant(req) } }); res.json({ data: { ...defaults, ...(row?.toJSON?.() || {}) } }); });
router.put("/transport/settings", auth, async (req, res) => { const allowed = ["enabled", "optimizationLevel", "maxRegionDistanceKm", "whatsappEnabled", "whatsappEvents", "messageTemplates", "fuelPrice", "provider"], payload = { usersId: tenant(req) }; for (const key of allowed) if (req.body?.[key] !== undefined) payload[key] = req.body[key]; if (payload.optimizationLevel && !["basic", "smart", "complete"].includes(payload.optimizationLevel)) payload.optimizationLevel = "basic"; const [row] = await TransportSettings.upsert(payload, { returning: true }); res.json({ data: row }); });

router.get("/transport/smart-zones", auth, async (req, res) => { const row = await TransportSettings.findOne({ where: { usersId: tenant(req) } }); res.json({ data: row?.smartZones || defaultSmartZones, history: row?.smartZonesHistory || [] }); });
router.put("/transport/smart-zones", auth, async (req, res) => {
  const usersId = tenant(req), config = sanitizeSmartZones(req.body), current = await TransportSettings.findOne({ where: { usersId } });
  if (!config.center) return res.status(400).json({ message: "Localize o endereço do estabelecimento antes de salvar as zonas." });
  const history = [...(Array.isArray(current?.smartZonesHistory) ? current.smartZonesHistory : [])];
  if (current?.smartZones?.center) history.unshift({ ...current.smartZones, savedAt: new Date().toISOString() });
  const [row] = await TransportSettings.upsert({ usersId, smartZones: config, smartZonesHistory: history.slice(0, 20), maxRegionDistanceKm: config.radii[3] }, { returning: true });
  res.json({ data: row.smartZones, history: row.smartZonesHistory, recalculation: "queued" });
  setImmediate(() => reclassifyCustomers(usersId, config).catch((error) => console.error("[smart-zones] reclassificacao falhou", error.message)));
});
router.post("/transport/smart-zones/restore", auth, async (req, res) => {
  const usersId = tenant(req), current = await TransportSettings.findOne({ where: { usersId } });
  if (!current) return res.status(404).json({ message: "Configuração de transporte não encontrada." });
  const history = Array.isArray(current.smartZonesHistory) ? current.smartZonesHistory : [], selected = req.body?.index === "default" ? { ...defaultSmartZones, center: current.smartZones?.center || null, address: current.smartZones?.address || "" } : history[Number(req.body?.index)];
  if (!selected) return res.status(404).json({ message: "Versão do histórico não encontrada." });
  const config = sanitizeSmartZones(selected), nextHistory = current.smartZones?.center ? [{ ...current.smartZones, savedAt: new Date().toISOString() }, ...history].slice(0, 20) : history;
  await current.update({ smartZones: config, smartZonesHistory: nextHistory, maxRegionDistanceKm: config.radii[3] });
  res.json({ data: config, history: nextHistory, recalculation: "queued" });
  setImmediate(() => reclassifyCustomers(usersId, config).catch((error) => console.error("[smart-zones] restauracao falhou", error.message)));
});

router.post("/transport/geocode", auth, async (req, res) => { const address = String(req.body?.address || "").trim(); if (address.length < 5) return res.status(400).json({ message: "Informe um endereço completo para localizar." }); const point = await geocodeAddress(address); if (!point) return res.status(422).json({ message: "Não encontramos esse endereço no mapa." }); res.json({ data: point }); });

router.get("/transport/regions", auth, async (req, res) => res.json({ data: await LogisticsRegion.findAll({ where: { usersId: tenant(req) }, order: [["active", "DESC"], ["code", "ASC"]] }) }));
router.post("/transport/regions", auth, async (req, res) => { const payload = regionPayload(req.body); if (!payload.code || !payload.name) return res.status(400).json({ message: "Código e nome da região são obrigatórios." }); if (!validCoordinate(payload.centerLat, payload.centerLng)) return res.status(400).json({ message: "Localize o centro da região no mapa antes de salvar." }); const row = await LogisticsRegion.create({ ...payload, usersId: tenant(req) }); res.status(201).json({ data: row }); });
router.put("/transport/regions/:id", auth, async (req, res) => { const row = await LogisticsRegion.findOne({ where: { id: req.params.id, usersId: tenant(req) } }); if (!row) return res.status(404).json({ message: "Região não encontrada." }); const payload = regionPayload({ ...row.toJSON(), ...req.body }); if (!payload.code || !payload.name || !validCoordinate(payload.centerLat, payload.centerLng)) return res.status(400).json({ message: "Preencha nome, código e localização válida." }); await row.update(payload); res.json({ data: row }); });
router.delete("/transport/regions/:id", auth, async (req, res) => { const usersId = tenant(req), id = req.params.id; await Promise.all([Custumers.update({ logisticsRegionId: null }, { where: { usersId, logisticsRegionId: id } }), TransportJob.update({ regionId: null }, { where: { usersId, regionId: id } })]); await LogisticsRegion.destroy({ where: { id, usersId } }); res.status(204).end(); });

router.get("/transport/vehicles", auth, async (req, res) => res.json({ data: await TransportVehicle.findAll({ where: { usersId: tenant(req) }, order: [["active", "DESC"], ["name", "ASC"]] }) }));
router.post("/transport/vehicles", auth, async (req, res) => res.status(201).json({ data: await TransportVehicle.create({ ...req.body, usersId: tenant(req) }) }));
router.put("/transport/vehicles/:id", auth, async (req, res) => { const row = await TransportVehicle.findOne({ where: { id: req.params.id, usersId: tenant(req) } }); if (!row) return res.status(404).json({ message: "Veículo não encontrado." }); await row.update(req.body); res.json({ data: row }); });

router.post("/transport/customers/:id/geocode", auth, async (req, res) => { const usersId = tenant(req), customer = await Custumers.findOne({ where: { id: req.params.id, usersId } }); if (!customer) return res.status(404).json({ message: "Cliente não encontrado." }); const address = [customer.address, customer.bairro, customer.city, customer.state, "Brasil"].filter(Boolean).join(", "); const point = await geocodeAddress(address); if (!point) { await customer.update({ geocodeStatus: "failed" }); return res.status(422).json({ message: "Não conseguimos identificar este endereço no mapa." }); } const settings = await TransportSettings.findOne({ where: { usersId } }), match = await resolveRegion(usersId, point, settings?.maxRegionDistanceKm || 2), zone = classifySmartZone(point, settings?.smartZones); await customer.update({ latitude: point.lat, longitude: point.lng, geocodedAt: new Date(), geocodeStatus: "located", logisticsRegionId: match?.region?.id || null, logisticsZoneColor: zone?.color || null, logisticsSectorCode: zone?.sectorCode || null, logisticsDistanceKm: zone?.distanceKm == null ? null : Number(zone.distanceKm.toFixed(2)) }); res.json({ data: { ...point, region: match?.region || null, zone } }); });
router.post("/transport/customers/geocode-pending", auth, async (req, res) => { const usersId = tenant(req), limit = Math.min(50, Math.max(1, Number(req.body?.limit) || 20)), customers = await Custumers.findAll({ where: { usersId, [Op.or]: [{ geocodeStatus: { [Op.ne]: "located" } }, { geocodeStatus: null }] }, limit, order: [["updatedAt", "DESC"]] }); const settings = await TransportSettings.findOne({ where: { usersId } }); let located = 0, failed = 0; for (const customer of customers) { const address = [customer.address, customer.bairro, customer.city, customer.state, "Brasil"].filter(Boolean).join(", "); try { const point = await geocodeAddress(address); if (!point) throw new Error("not-found"); const match = await resolveRegion(usersId, point, settings?.maxRegionDistanceKm || 2); await customer.update({ latitude: point.lat, longitude: point.lng, geocodedAt: new Date(), geocodeStatus: "located", logisticsRegionId: match?.region?.id || null }); located += 1; } catch { await customer.update({ geocodeStatus: "failed" }); failed += 1; } } res.json({ data: { processed: customers.length, located, failed } }); });
router.put("/transport/customers/:id/preferences", auth, async (req, res) => { const customer = await Custumers.findOne({ where: { id: req.params.id, usersId: tenant(req) } }); if (!customer) return res.status(404).json({ message: "Cliente não encontrado." }); await customer.update({ taxiDogNotifications: req.body?.taxiDogNotifications || {}, logisticsRegionId: req.body?.logisticsRegionId ?? customer.logisticsRegionId }); res.json({ data: customer }); });

router.get("/transport/suggestions", auth, async (req, res) => {
  const usersId = tenant(req);
  const customer = await Custumers.findOne({ where: { id: req.query.customerId, usersId } });
  if (!customer) return res.status(404).json({ message: "Cliente não encontrado." });
  let region = customer.logisticsRegionId ? await LogisticsRegion.findOne({ where: { id: customer.logisticsRegionId, usersId } }) : null;
  const settings = await TransportSettings.findOne({ where: { usersId } });
  if (!region && customer.latitude != null && customer.longitude != null) {
    const match = await resolveRegion(usersId, { lat: Number(customer.latitude), lng: Number(customer.longitude) }, settings?.maxRegionDistanceKm || 2);
    region = match?.region || null;
    if (region) await customer.update({ logisticsRegionId: region.id });
  }
  const zone = customer.latitude != null && customer.longitude != null
    ? classifySmartZone({ lat: Number(customer.latitude), lng: Number(customer.longitude) }, settings?.smartZones)
    : null;
  const zoneColors = { verde: "#22c55e", amarelo: "#eab308", vermelho: "#ef4444", azul: "#3b82f6" };
  const zoneRegion = zone?.sectorCode ? { id: `smart-${zone.sectorCode}`, code: `${String(zone.color || "").slice(0, 1).toUpperCase()}${zone.sectorCode}`, name: `Setor ${zone.sectorCode}`, color: zoneColors[zone.color] || "#64748b", zoneColor: zone.color, sectorCode: zone.sectorCode, distanceKm: zone.distanceKm } : null;
  region = zoneRegion || region;
  const similarCustomers = zone?.sectorCode ? await Custumers.findAll({
    where: { usersId, id: { [Op.ne]: customer.id }, logisticsZoneColor: zone.color, logisticsSectorCode: zone.sectorCode },
    attributes: ["id", "name", "logisticsDistanceKm"], limit: 8,
  }) : [];
  const similarIds = similarCustomers.map((item) => item.id);
  const nearbyPetRows = similarIds.length ? await Pets.findAll({ where: { usersId, custumerId: { [Op.in]: similarIds } }, attributes: ["id", "name", "custumerId"], limit: 8 }) : [];
  const tutorById = new Map(similarCustomers.map((item) => [String(item.id), item]));
  const nearbyPets = nearbyPetRows.slice(0, 6).map((pet) => ({ id: pet.id, name: pet.name, tutorName: tutorById.get(String(pet.custumerId))?.name || "Tutor", code: region?.code || "", color: region?.color || "#64748b", distanceKm: Number(tutorById.get(String(pet.custumerId))?.logisticsDistanceKm || 0) }));
  const date = String(req.query.date || "").slice(0, 10);
  const appointments = await Appointment.findAll({ attributes: ["id", "time"], where: { usersId, date: dateWindow(date) } });
  const timeById = new Map(appointments.map((item) => [String(item.id), String(item.time || "").slice(0, 5)]));
  const jobs = customer.logisticsRegionId ? await TransportJob.findAll({ where: { usersId, regionId: customer.logisticsRegionId, appointmentId: { [Op.in]: [...timeById.keys()] } } }) : [];
  const times = [...new Set(jobs.map((job) => job.pickupTime?.slice?.(0, 5) || timeById.get(String(job.appointmentId))).filter(Boolean))].sort();
  res.json({ data: { region, zone, nearbyPets, nearbyCount: nearbyPets.length, recommendedTimes: times.slice(0, 4), message: region ? `Cliente da região ${region.code}. ${nearbyPets.length ? `${nearbyPets.length} pet(s) próximo(s) com a mesma classificação.` : "Ainda não há pets próximos classificados nesta região."}` : "Localização ou região pendente." } });
});

router.get("/transport/jobs", auth, async (req, res) => { const usersId = tenant(req), date = String(req.query.date || "").slice(0, 10), appointments = await Appointment.findAll({ attributes: ["id"], where: { usersId, ...(date ? { date: dateWindow(date) } : {}) } }), ids = appointments.map((item) => item.id), jobs = ids.length ? await TransportJob.findAll({ where: { usersId, appointmentId: { [Op.in]: ids } }, order: [["routeSequence", "ASC"], ["pickupTime", "ASC"]] }) : [], regionIds = [...new Set(jobs.map((item) => item.regionId).filter(Boolean))], vehicleIds = [...new Set(jobs.map((item) => item.vehicleId).filter(Boolean))], [regions, vehicles] = await Promise.all([regionIds.length ? LogisticsRegion.findAll({ where: { id: { [Op.in]: regionIds }, usersId } }) : [], vehicleIds.length ? TransportVehicle.findAll({ where: { id: { [Op.in]: vehicleIds }, usersId } }) : []]), byRegion = new Map(regions.map((item) => [String(item.id), item.toJSON()])), byVehicle = new Map(vehicles.map((item) => [String(item.id), item.toJSON()])); res.json({ data: jobs.map((item) => ({ ...item.toJSON(), region: byRegion.get(String(item.regionId)) || null, vehicle: byVehicle.get(String(item.vehicleId)) || null })) }); });
router.get("/transport/jobs/appointment/:appointmentId", auth, async (req, res) => res.json({ data: await TransportJob.findOne({ where: { appointmentId: req.params.appointmentId, usersId: tenant(req) } }) }));
router.put("/transport/jobs/:id", auth, async (req, res) => { const row = await TransportJob.findOne({ where: { id: req.params.id, usersId: tenant(req) } }); if (!row) return res.status(404).json({ message: "Transporte não encontrado." }); const allowed = ["driverId", "driverName", "vehicleId", "pickupTime", "deliveryTime", "regionId", "notes"], payload = {}; for (const key of allowed) if (req.body?.[key] !== undefined) payload[key] = req.body[key] || null; await row.update(payload); res.json({ data: row }); });
router.post("/transport/jobs", auth, async (req, res) => { const usersId = tenant(req), appointment = await Appointment.findOne({ where: { id: req.body.appointmentId, usersId } }); if (!appointment) return res.status(404).json({ message: "Agendamento não encontrado." }); const payload = { ...req.body, usersId }; if (!validCoordinate(payload.latitude, payload.longitude) && String(payload.pickupAddress || payload.deliveryAddress || "").trim()) { try { const point = await geocodeAddress(payload.pickupAddress || payload.deliveryAddress), settings = await TransportSettings.findOne({ where: { usersId } }), match = await resolveRegion(usersId, point, settings?.maxRegionDistanceKm || 2); if (point) Object.assign(payload, { latitude: point.lat, longitude: point.lng, geocodeStatus: "located", regionId: match?.region?.id || null }); else payload.geocodeStatus = "failed"; } catch { payload.geocodeStatus = "pending"; } } const [job] = await TransportJob.upsert(payload, { returning: true }); res.json({ data: job }); });
router.delete("/transport/jobs/appointment/:appointmentId", auth, async (req, res) => { await TransportJob.destroy({ where: { appointmentId: req.params.appointmentId, usersId: tenant(req) } }); res.status(204).end(); });
router.get("/transport/jobs/:id/history", auth, async (req, res) => res.json({ data: await TransportEvent.findAll({ where: { transportJobId: req.params.id, usersId: tenant(req) }, order: [["createdAt", "ASC"]] }) }));
router.post("/transport/jobs/:id/status", auth, async (req, res) => { const usersId = tenant(req), job = await TransportJob.findOne({ where: { id: req.params.id, usersId } }); if (!job) return res.status(404).json({ message: "Transporte não encontrado." }); const next = String(req.body.status || ""), previous = job.status, eventType = String(req.body.eventType || next), key = `${job.id}:${eventType}:${new Date().toISOString().slice(0, 10)}`; await job.update({ status: next, driverId: req.body.driverId || job.driverId }); await TransportEvent.create({ usersId, transportJobId: job.id, appointmentId: job.appointmentId, eventType, previousStatus: previous, newStatus: next, actorId: req.user.id, actorName: "Equipe", metadata: { sendWhatsapp: Boolean(req.body.sendWhatsapp) } }); let whatsapp = { status: "not_requested" }; if (req.body.sendWhatsapp) { const existing = await TransportMessageLog.findOne({ where: { idempotencyKey: key, usersId } }); if (existing?.status === "sent") whatsapp = { status: existing.status, duplicatePrevented: true }; else { const log = existing || await TransportMessageLog.create({ usersId, transportJobId: job.id, eventType, idempotencyKey: key, status: "pending" }); try { const sent = await sendTransportCustomerMessage({ appointmentId: job.appointmentId, eventType }); await log.update({ status: sent.status, message: sent.message || null, recipient: sent.recipient || null, sentAt: sent.status === "sent" ? new Date() : null, error: null }); whatsapp = sent; } catch (error) { await log.update({ status: "failed", error: error.message }); whatsapp = { status: "failed", retryable: true }; } } } res.json({ data: job, whatsapp }); });

router.post("/transport/optimize", auth, async (req, res) => { const usersId = tenant(req), settings = await TransportSettings.findOne({ where: { usersId } }), level = settings?.optimizationLevel || "basic", jobs = await TransportJob.findAll({ where: { usersId, id: { [Op.in]: req.body.jobIds || [] } } }); let start = req.body.start && validCoordinate(req.body.start.lat, req.body.start.lng) ? { lat: Number(req.body.start.lat), lng: Number(req.body.start.lng) } : null; if (!start && req.body.startAddress) start = await geocodeAddress(req.body.startAddress); const located = jobs.filter((item) => validCoordinate(item.latitude, item.longitude)).map((item) => ({ ...item.toJSON(), lat: Number(item.latitude), lng: Number(item.longitude) })), pending = jobs.filter((item) => !validCoordinate(item.latitude, item.longitude)).map((item) => ({ ...item.toJSON(), distanceFromPreviousKm: 0 })); let ordered; if (level === "basic") ordered = [...located].sort((a, b) => String(a.regionId || "zzz").localeCompare(String(b.regionId || "zzz")) || String(a.pickupTime || a.deliveryTime || "").localeCompare(String(b.pickupTime || b.deliveryTime || ""))); else if (level === "smart") { const groups = new Map(); for (const item of located) { const key = String(item.regionId || "sem-regiao"); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(item); } ordered = [...groups.values()].flatMap((group) => optimizeNearestNeighbor(group, start)); } else ordered = optimizeNearestNeighbor(located, start); ordered = [...ordered, ...pending]; if (level === "basic") ordered = ordered.map((item, index) => ({ ...item, distanceFromPreviousKm: index ? Number(distanceKm(ordered[index - 1], item)?.toFixed(2) || 0) : start ? Number(distanceKm(start, item)?.toFixed(2) || 0) : 0 })); const summary = summarizeRoute(ordered); let elapsed = 0; await Promise.all(ordered.map((item, index) => { elapsed += index ? Math.round((Number(item.distanceFromPreviousKm || 0) / 28) * 60) + 5 : 0; item.etaMinutes = elapsed; item.routeSequence = index + 1; return TransportJob.update({ routeSequence: index + 1, etaMinutes: elapsed }, { where: { id: item.id, usersId } }); })); res.json({ data: ordered, summary: { ...summary, located: located.length, pending: pending.length, level } }); });

export default router;
