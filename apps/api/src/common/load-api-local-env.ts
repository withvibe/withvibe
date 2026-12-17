// main imports this before AppModule/db evaluation. Never expose server env to
// Next public config. Existing process/.env values retain precedence.
import { config } from "dotenv";
if (process.env.WITHVIBE_ISOLATED_DEV !== "true") config({ path: ".env.local", override: false });
