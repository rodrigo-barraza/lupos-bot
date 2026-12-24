let user: unknown = null;
let message: unknown = null;
let startTime: unknown = null;
let endTime: unknown = null;
let traceId: string | null = null;

const CurrentService = {
  setUser(newUser: unknown): void {
    user = newUser;
  },
  getUser(): unknown {
    return user;
  },
  setMessage(newMessage: unknown): void {
    message = newMessage;
  },
  getMessage(): unknown {
    return message;
  },
  setStartTime(newStartTime: unknown): void {
    startTime = newStartTime;
  },
  getStartTime(): unknown {
    return startTime;
  },
  setEndTime(newEndTime: unknown): void {
    endTime = newEndTime;
  },
  getEndTime(): unknown {
    return endTime;
  },
  setTraceId(newTraceId: string | null): void {
    traceId = newTraceId;
  },
  getTraceId(): string | null {
    return traceId;
  },
  clearTraceId(): void {
    traceId = null;
  },
};

export default CurrentService;
