import { bind } from "./abi.mjs";

let task, session, reuse;
self.onmessage = ({ data: { id, module, input, reuseInstance } }) => {
  if (module) {
    task = module;
    reuse = reuseInstance;
  }
  try {
    if (reuse) session ??= bind(task);
    if (input === undefined) {
      self.postMessage({ id });
      return;
    }
    const output = (session ?? bind(task))(input).slice();
    self.postMessage({ id, output }, [output.buffer]);
  } catch (error) {
    // A trap can leave the stack and globals inconsistent. Bind a fresh
    // instance only when another call arrives, never replaying the failure.
    session = undefined;
    self.postMessage({ id, error: error.message });
  }
};
