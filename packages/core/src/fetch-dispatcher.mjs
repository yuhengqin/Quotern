import { util } from 'undici';

/** @typedef {{
 *   readonly aborted: boolean,
 *   readonly rawHeaders: Buffer[] | undefined,
 *   abort(error?: Error): void,
 *   pause(): void,
 *   resume(): void,
 * }} FetchController
 */
/** @typedef {{
 *   onRequestStart(controller: FetchController): void,
 *   onResponseStarted?(): void,
 *   onResponseStart(controller: FetchController, status: number, headers: import('node:http').IncomingHttpHeaders, statusText: string): void,
 *   onResponseData(controller: FetchController, chunk: Buffer): void,
 *   onResponseEnd(controller: FetchController): void,
 *   onResponseError(controller: FetchController, error: Error): void,
 * }} FetchDispatchHandler
 */

/** Adapt a request-scoped Undici 6 agent for Node's built-in fetch.
 * @param {import('undici').Dispatcher} agent
 */
export function fetchDispatcher(agent) {
  return {
    /**
     * @param {import('undici').Dispatcher.DispatchOptions} options
     * @param {import('undici').Dispatcher.DispatchHandlers | FetchDispatchHandler} handler
     */
    dispatch(options, handler) {
      // Node's built-in fetch uses the newer handler contract starting with
      // Undici 8. Keep Undici 6 for Node 20.10 and adapt only that contract.
      if (!('onRequestStart' in handler)) return agent.dispatch(options, handler);

      /** @type {((error?: Error) => void) | undefined} */
      let abortRequest;
      /** @type {(() => void) | undefined} */
      let resumeReading;
      /** @type {Buffer[] | undefined} */
      let rawHeaders;
      let aborted = false;
      let paused = false;
      /** @type {FetchController} */
      const controller = {
        get aborted() { return aborted; },
        get rawHeaders() { return rawHeaders; },
        abort(error) {
          aborted = true;
          abortRequest?.(error);
        },
        pause() { paused = true; },
        resume() {
          if (!paused) return;
          paused = false;
          resumeReading?.();
        },
      };
      return agent.dispatch(options, {
        onConnect(abort) {
          abortRequest = abort;
          handler.onRequestStart(controller);
        },
        onResponseStarted() { handler.onResponseStarted?.(); },
        onHeaders(status, headers, resume, statusText) {
          rawHeaders = headers;
          resumeReading = resume;
          handler.onResponseStart(controller, status, util.parseHeaders(headers), statusText);
          return !paused;
        },
        onData(chunk) {
          handler.onResponseData(controller, chunk);
          return !paused;
        },
        onComplete() { handler.onResponseEnd(controller); },
        onError(error) { handler.onResponseError(controller, error); },
      });
    },
  };
}
