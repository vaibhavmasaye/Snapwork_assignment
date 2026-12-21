import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRolePool } from "../helpers/db.js";

let orders: Pool;
let receiver: Pool;

beforeAll(() => {
  orders = createRolePool("orders_app");
  receiver = createRolePool("receiver_app");
});

afterAll(async () => {
  await Promise.all([orders.end(), receiver.end()]);
});

const denied = { code: "42501" };

describe("database role isolation (TT-12)", () => {
  it("runs each service as its own non-owner role", async () => {
    expect((await orders.query("SELECT current_user AS u")).rows[0].u).toBe("orders_app");
    expect((await receiver.query("SELECT current_user AS u")).rows[0].u).toBe("receiver_app");
  });

  it.each([
    "SELECT 1 FROM receiver.inbox",
    "SELECT 1 FROM receiver.notifications",
    "INSERT INTO sender.users (email, password_hash) VALUES ('x@y.z', 'h')",
    "UPDATE sender.users SET password_hash = 'h'",
    "UPDATE sender.orders SET quantity = 1",
    "DELETE FROM sender.orders",
    "DELETE FROM sender.outbox",
    "DELETE FROM sender.order_requests",
    "TRUNCATE sender.outbox",
    "DROP TABLE sender.orders",
    "CREATE TABLE sender.evil (id int)",
    "SET ROLE receiver_app",
  ])("orders_app cannot: %s", async (sql) => {
    await expect(orders.query(sql)).rejects.toMatchObject(denied);
  });

  it.each([
    "SELECT 1 FROM sender.users",
    "SELECT 1 FROM sender.sessions",
    "SELECT 1 FROM sender.orders",
    "SELECT 1 FROM sender.outbox",
    "UPDATE receiver.notifications SET quantity = 1",
    "DELETE FROM receiver.inbox",
    "UPDATE receiver.inbox SET content_digest = content_digest",
    "CREATE TABLE receiver.evil (id int)",
    "SET ROLE orders_app",
  ])("receiver_app cannot: %s", async (sql) => {
    await expect(receiver.query(sql)).rejects.toMatchObject(denied);
  });
});
