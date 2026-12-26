function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function mergeConfig(base, override) {
  const result = { ...base };
  if (!isPlainObject(override)) {
    return result;
  }
  for (const key of Object.keys(override)) {
    if (isPlainObject(override[key]) && result[key] && (typeof result[key] === "object" || typeof result[key] === "function")) {
      result[key] = mergeConfig(result[key], override[key]);
    } else {
      result[key] = override[key];
    }
  }
  return result;
}
