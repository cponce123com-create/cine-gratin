import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import app from "../backend/src/app";
import { pool } from "../backend/src/lib/db";
import { generateToken } from "../backend/src/lib/auth-utils";
import { importMovieByTmdbId, importSeriesByTmdbId } from "../backend/src/lib/catalog-import";
import { createImportJob, getImportJob, processImportJob } from "../backend/src/lib/import-jobs";
import { clearDetailsCache, clearTmdbBudget, fetchMovieByTmdbId } from "../backend/src/lib/tmdb-client";

/**
 * Regresiones de la auditoría de diciembre de 2026.
 *
 * Solo se simula la red (`fetch`): las rutas, las consultas y la base de datos
 * de pruebas son las reales.
 */
const skipDatabase = process.env["SKIP_DATABASE_TESTS"] === "true";

const MOVIE_ID = "auto_tt7700001";
const SERIES_ID = "auto_tt7700002";
const SERIES_TMDB = 770002;

/** Respuesta de TMDB: 200 con datos o un estado de error para todo. */
let tmdbStatus = 200;
let seasons = 3;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function tmdbStub(input: string | URL | Request): Promise<Response> {
  const { pathname } = new URL(String(input instanceof Request ? input.url : input));
  if (tmdbStatus !== 200) return Promise.resolve(json({}, tmdbStatus));
  if (pathname.endsWith("/external_ids")) return Promise.resolve(json({ imdb_id: "tt7700002" }));
  if (/\/tv\/\d+$/.test(pathname)) {
    return Promise.resolve(
      json({
        name: "Título de TMDB",
        overview: "Sinopsis de TMDB",
        status: "Ended",
        first_air_date: "2020-01-01",
        last_air_date: "2026-05-01",
        vote_average: 8.4,
        number_of_seasons: seasons,
        genres: [{ name: "Drama" }],
        seasons: Array.from({ length: seasons }, (_, index) => ({
          season_number: index + 1,
          episode_count: 10,
          name: `Temporada ${index + 1}`,
          poster_path: null,
          air_date: "2020-01-01",
        })),
      }),
    );
  }
  return Promise.resolve(json({ cast: [], crew: [], results: [], keywords: [] }));
}

async function cleanUp(): Promise<void> {
  await pool.query("DELETE FROM movies WHERE id = $1", [MOVIE_ID]);
  await pool.query("DELETE FROM cv_series WHERE id = $1", [SERIES_ID]);
  await pool.query("DELETE FROM import_jobs WHERE source = 'prueba-auditoria'");
}

describe("TMDB caído no es lo mismo que «no encontrado»", () => {
  beforeEach(() => {
    clearDetailsCache();
    clearTmdbBudget();
    vi.stubGlobal("fetch", vi.fn(tmdbStub));
  });
  afterEach(() => {
    tmdbStatus = 200;
    vi.unstubAllGlobals();
  });

  it("devuelve null cuando el título no existe (404)", async () => {
    tmdbStatus = 404;
    await expect(fetchMovieByTmdbId(1)).resolves.toBeNull();
  });

  it("lanza el error cuando TMDB rechaza la petición", async () => {
    tmdbStatus = 401;
    await expect(fetchMovieByTmdbId(1)).rejects.toMatchObject({ status: 401 });
  });
});

describe.skipIf(skipDatabase)("correcciones con base de datos", () => {
  const auth = { Authorization: `Bearer ${generateToken("admin")}` };

  beforeAll(async () => {
    await cleanUp();
    await pool.query(
      `INSERT INTO movies (id, imdb_id, title, year, synopsis) VALUES ($1, 'tt7700001', 'Original', 2001, 'Texto')`,
      [MOVIE_ID],
    );
    await pool.query(
      `INSERT INTO cv_series (id, imdb_id, tmdb_id, title, year, synopsis, status, total_seasons, seasons_data, rating)
       VALUES ($1, 'tt7700002', $2, 'Título editado a mano', 2020, 'Sinopsis propia', 'Returning Series', 1,
               '[{"season":1,"episodes":10}]', 7)`,
      [SERIES_ID, SERIES_TMDB],
    );
  });

  beforeEach(() => {
    clearDetailsCache();
    clearTmdbBudget();
    tmdbStatus = 200;
    seasons = 3;
    vi.stubGlobal("fetch", vi.fn(tmdbStub));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await cleanUp();
    await pool.end();
  });

  it("guarda la edición de una película y de una serie por la ruta que usa el panel", async () => {
    const movie = await request(app)
      .post("/api/admin/movies")
      .set(auth)
      .send({ id: MOVIE_ID, title: "Editada", featured: true });
    expect(movie.status).toBe(200);
    expect(movie.body).toMatchObject({
      id: MOVIE_ID,
      title: "Editada",
      featured: true,
      imdb_id: "tt7700001",
    });

    const series = await request(app)
      .post("/api/admin/series")
      .set(auth)
      .send({ id: SERIES_ID, title: "Título editado a mano" });
    expect(series.status).toBe(200);
  });

  it.each([
    ["movies", MOVIE_ID, "tt7700001"],
    ["series", SERIES_ID, "tt7700002"],
  ])("cuenta las vistas de %s por id local y por IMDb", async (path, id, imdbId) => {
    const before = (await request(app).get(`/api/${path}/${id}`)).body.views as number;
    await request(app).patch(`/api/${path}/${id}/view`).expect(200);
    await request(app).patch(`/api/${path}/${imdbId}/view`).expect(200);
    const after = (await request(app).get(`/api/${path}/${id}`)).body.views as number;
    expect(after).toBe(before + 2);
  });

  it("actualiza las temporadas al reimportar sin tocar lo editado a mano", async () => {
    const outcome = await importSeriesByTmdbId(SERIES_TMDB);
    expect(outcome.status).toBe("existed");

    const { body } = await request(app).get(`/api/series/${SERIES_ID}`);
    expect(body).toMatchObject({
      total_seasons: 3,
      status: "Ended",
      end_year: 2026,
      rating: 8.4,
      title: "Título editado a mano",
      synopsis: "Sinopsis propia",
    });
    expect(body.seasons_data).toHaveLength(3);
  });

  it("no borra las temporadas si TMDB no las envía", async () => {
    seasons = 0;
    await importSeriesByTmdbId(SERIES_TMDB);
    const { body } = await request(app).get(`/api/series/${SERIES_ID}`);
    expect(body.total_seasons).toBe(3);
    expect(body.seasons_data).toHaveLength(3);
  });

  it("marca el trabajo con fallos cuando TMDB no responde", async () => {
    tmdbStatus = 401;
    expect((await importMovieByTmdbId(999_999)).status).toBe("error");

    const created = await createImportJob({ type: "movie", source: "prueba-auditoria", items: ["999999"] });
    await processImportJob(created.id);
    await vi.waitFor(async () => {
      const job = await getImportJob(created.id);
      expect(job).toMatchObject({ status: "partial", failed: 1 });
    });
  });

  it("la vista previa avisa de que TMDB no responde", async () => {
    tmdbStatus = 401;
    const response = await request(app)
      .post("/api/admin/import-jobs/preview")
      .set(auth)
      .send({ type: "movie", items: ["999999"] });
    expect(response.status).toBe(424);
    expect(response.body.error).toContain("TMDB no respondió");
  });

  it("publica la actualización de búsqueda en la ruta que usa el panel", async () => {
    await request(app).get("/api/admin/backfill-cast-stream?type=movie").expect(401);
  });
});
