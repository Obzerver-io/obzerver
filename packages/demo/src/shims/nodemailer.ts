// Email is off in the demo: sending fails with a clear message.
const createTransport = () => ({ sendMail: async () => { throw new Error('Email is not available in the demo'); }, verify: async () => { throw new Error('Email is not available in the demo'); }, close: () => {} });
export default { createTransport };
export type Transporter = ReturnType<typeof createTransport>;
