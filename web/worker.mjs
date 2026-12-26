import { bind } from "./abi.mjs";

let task, session;
self.onmessage = ({ data: { id, module, input, reuseInstance } }) => {
  if (module) {
    task = module;
    if (reuseInstance) session = bind(module);
    self.postMessage({ id });
    return;
  }
  try {
    const output = (session ?? bind(task))(input).slice();
    self.postMessage({ id, output }, [output.buffer]);
  } catch (error) {
    // A trap can leave an instance's stack and globals inconsistent.
    if (session) session = bind(task);
    self.postMessage({ id, error: error.message });
  }
};
