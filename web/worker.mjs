import { execute } from "./abi.mjs";

let task;
self.onmessage = ({ data: { id, module, input } }) => {
  if (module) {
    task = module;
    self.postMessage({ id });
    return;
  }
  try {
    const output = execute(task, input).slice();
    self.postMessage({ id, output }, [output.buffer]);
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
