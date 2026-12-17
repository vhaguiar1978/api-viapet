import test from "node:test";
import assert from "node:assert/strict";
import { classifySmartZone } from "../service/transportGeo.js";

const config = { center: { lat: 0, lng: 0 }, radii: [2, 5, 7, 10], sectorAngles: [0, 45, 90, 135, 180, 225, 270, 315] };
const point = (distanceKm, bearing) => {
  const angular = distanceKm / 111.195, radians = bearing * Math.PI / 180;
  return { lat: Math.cos(radians) * angular, lng: Math.sin(radians) * angular };
};

test("classifica as quatro faixas por distancia geografica", () => {
  assert.equal(classifySmartZone(point(1, 20), config).color, "verde");
  assert.equal(classifySmartZone(point(3, 20), config).color, "amarelo");
  assert.equal(classifySmartZone(point(6, 20), config).color, "vermelho");
  assert.equal(classifySmartZone(point(8, 20), config).color, "azul");
  assert.equal(classifySmartZone(point(11, 20), config).color, "fora");
});

test("os oito setores cobrem toda a volta sem lacunas", () => {
  const sectors = Array.from({ length: 360 }, (_, bearing) => classifySmartZone(point(1, bearing), config).sectorCode);
  assert.deepEqual([...new Set(sectors)].sort(), ["01", "02", "03", "04", "05", "06", "07", "08"]);
  assert.ok(sectors.every(Boolean));
});
