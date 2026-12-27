import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.daily(
  "purge stored newsletter text",
  { hourUTC: 4, minuteUTC: 0 },
  internal.newsletterText.purge,
);

export default crons;
