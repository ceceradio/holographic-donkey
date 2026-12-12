import type { AuditLog } from "./audit.ts";
import type { RateLimiter } from "./auth/rate-limit.ts";
import type { Challenges, SecondFactors } from "./auth/second-factor.ts";
import type { Sessions } from "./auth/sessions.ts";
import type { Config } from "./config.ts";
import type { SecretBox } from "./crypto.ts";
import type { Db } from "./db.ts";
import type { ThreadEvents } from "./events.ts";
import type { GithubApp } from "./github.ts";
import type { HostHub } from "./hub.ts";
import type { Kv } from "./kv.ts";
import type { Logger } from "./log.ts";
import type { Secrets } from "./secrets.ts";
import type { Templates } from "./templates.ts";
import type { Turns } from "./turns.ts";

/** Everything a route or service needs, built once in app.ts. */
export interface Services {
  config: Config;
  db: Db;
  kv: Kv;
  log: Logger;
  box: SecretBox;
  audit: AuditLog;
  sessions: Sessions;
  challenges: Challenges;
  secondFactors: SecondFactors;
  limiter: RateLimiter;
  /** Undefined when no GitHub App is configured. */
  github?: GithubApp;
  hub: HostHub;
  turns: Turns;
  secrets: Secrets;
  templates: Templates;
  events: ThreadEvents;
  now: () => Date;
}
