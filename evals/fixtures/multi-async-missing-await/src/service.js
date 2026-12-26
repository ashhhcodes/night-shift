import { findUserById } from "./repo.js";

export async function getUserGreeting(id) {
  const user = findUserById(id);
  if (!user) {
    return "Hello, Guest";
  }
  return `Hello, ${user.name.trim()}`;
}
