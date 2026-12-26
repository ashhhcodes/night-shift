export function getServicePort(env = {}) {
  const raw = Number(env.PORT || 3000);
  return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : 3000;
}
