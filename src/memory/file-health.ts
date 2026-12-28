import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { DENSE_LINE_THRESHOLD } from "../media/reader.js";

/**
 * #481: the daily health checks for saved files; each should always be zero. Reads only `files` and `file_chunks`.
 * (A third, "media texts with no file record", waits for the module that holds every read of `messages`, tracker 1.11.)
 */
export interface FileHealth {
  /** Photos whose whole-image reading is dense (many lines) with no strips reading: never tried, or no strip gave text (#495). */
  densePhotosNotInStrips: number;
  /** Files saved with no one-line summary. */
  emptySummary: number;
}

export async function fileHealth(db: Db): Promise<FileHealth> {
  const count = async (query: ReturnType<typeof sql>): Promise<number> => {
    const result = (await db.execute(query)) as unknown as { rows: { n: number }[] };
    return Number(result.rows[0]?.n ?? 0);
  };
  return {
    densePhotosNotInStrips: await count(sql`
      select count(distinct f.id)::int as n from files f
      join file_chunks c on c.file_id = f.id and c.heading = 'Transcription'
      where f.kind = 'image'
        and length(c.text) - length(replace(c.text, E'\n', '')) + 1 >= ${DENSE_LINE_THRESHOLD}
        and not exists (select 1 from file_chunks s where s.file_id = f.id and s.heading = 'Transcription (strips)')`),
    emptySummary: await count(sql`select count(*)::int as n from files where summary is null or btrim(summary) = ''`),
  };
}
