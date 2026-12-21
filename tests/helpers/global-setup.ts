import { migrate } from "../../packages/db/migrate.js";
import { testDatabaseUrl } from "./env.js";

export default async function setup(): Promise<void> {
  await migrate(testDatabaseUrl());
}
