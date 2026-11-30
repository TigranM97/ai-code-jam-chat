import { prepareTestDatabase } from './prepare-db.js';

export default async function setup() {
  process.env.DATABASE_URL = await prepareTestDatabase('chat_test');
  // Second server for the XMPP federation tests.
  await prepareTestDatabase('chat_test_b');
}
