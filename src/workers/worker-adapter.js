/**
 * Standard pluggable worker contract.
 * Any coding agent / LLM runtime implementing this interface can execute isolated tasks
 * while the deterministic control plane handles git worktrees, verification, and checkpoints.
 */
export class WorkerAdapter {
  /**
   * @param {object} params
   * @param {string} params.worktreePath
   * @param {object} params.task
   * @param {number} params.attempt
   * @param {object|null} params.feedback
   * @param {object} params.budget
   * @returns {Promise<object>} WorkerResult
   */
  async executeTask(_params) {
    throw new Error(`${this.constructor.name} must implement executeTask()`);
  }
}
