export type Gate = {
  // Settles when a caller waits at the gate.
  reached: Promise<void>;
  // Waits at the gate until it is opened.
  pass: () => Promise<void>;
  open: () => void;
};

// A place where a test holds one step of a run until another run has done its part.
export function gate(): Gate {
  let reach: () => void = () => undefined;
  let open: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    reached,
    pass: async () => {
      reach();
      await opened;
    },
    open: () => {
      open();
    },
  };
}
