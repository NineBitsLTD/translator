/**
 * @typedef {object} Job
 * @property {AsyncGenerator<void, any, void>} steps the work, giving way after each of its steps
 * @property {string} owner whose work it is
 * @property {number} priority
 * @property {AbortSignal | undefined} signal
 * @property {(result: any) => void} resolve
 * @property {(error: any) => void} reject
 */

/**
 * Work done one step at a time: that of a higher priority first, owners of the same priority taking
 * turns after every step, the work of one owner in the order it came.
 */
export class TurnQueue {

    constructor() {
        /** @type {Job[]} */
        this._jobs = [];
        /** @type {Map<string, number>} when each owner with work here had its last step */
        this._served = new Map();
        this._steps = 0;
        this._working = false;
    }

    /** @returns {number} the work that is not finished */
    get size() {
        return this._jobs.length;
    }

    /**
     * @template T
     * @param {AsyncGenerator<void, T, void>} steps
     * @param {{ owner?: string, priority?: number, signal?: AbortSignal }} [options] an aborted work gets its
     *   next step at once, to end itself
     * @returns {Promise<T>} what the work returns
     */
    add(steps, { owner = '', priority = 0, signal } = {}) {
        const result = new Promise((resolve, reject) => {
            this._jobs.push({ steps, owner, priority: Number(priority) || 0, signal, resolve, reject });
        });
        if (!this._working) this._work();
        return result;
    }

    /** @returns {Job} whose step is next */
    _next() {
        const aborted = this._jobs.find(job => job.signal?.aborted);
        if (aborted) return aborted;
        const highest = Math.max(...this._jobs.map(job => job.priority));
        const lastTurn = job => this._served.get(job.owner) ?? 0;
        return this._jobs.filter(job => job.priority === highest).reduce((best, job) => (lastTurn(job) < lastTurn(best) ? job : best));
    }

    async _work() {
        this._working = true;
        while (this._jobs.length) {
            const job = this._next();
            this._served.set(job.owner, ++this._steps);
            try {
                const { done, value } = await job.steps.next();
                if (done) this._finish(job, () => job.resolve(value));
            } catch (error) {
                this._finish(job, () => job.reject(error));
            }
        }
        this._working = false;
    }

    /**
     * @param {Job} job
     * @param {() => void} settle
     */
    _finish(job, settle) {
        this._jobs.splice(this._jobs.indexOf(job), 1);
        if (!this._jobs.some(other => other.owner === job.owner)) this._served.delete(job.owner);
        settle();
    }
}
