const USERS = new Map([
  ["u1", { id: "u1", name: "Ada Lovelace" }],
  ["u2", { id: "u2", name: "  Grace Hopper  " }]
]);

export async function findUserById(id) {
  await Promise.resolve();
  return USERS.get(id) || null;
}
