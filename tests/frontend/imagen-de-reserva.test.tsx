// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import HeroCarousel from "@/components/HeroCarousel";
import MediaCard from "@/components/MediaCard";
import { FALLBACK_BG } from "@/components/detail/constants";

/**
 * Una imagen de reserva que también puede fallar (externa, o tapada por el
 * srcset de la imagen rota) dispara `onError` sin fin y congela la página.
 */
const movie = {
  id: "auto_tt1",
  title: "Prueba",
  poster_url: "https://image.tmdb.org/t/p/w500/p.jpg",
  background_url: "https://image.tmdb.org/t/p/w1280/b.jpg",
};

describe("imagen de reserva", () => {
  it("está incluida en el código y no depende de la red", () => {
    expect(FALLBACK_BG.startsWith("data:image/")).toBe(true);
  });

  it.each([
    ["la tarjeta", <MediaCard key="card" item={movie} type="movie" />],
    ["la portada", <HeroCarousel key="hero" items={[{ item: movie, type: "movie" }]} />],
  ])("reemplaza por completo la imagen rota en %s", (_name, element) => {
    render(<MemoryRouter>{element}</MemoryRouter>);
    const image = screen.getByAltText("Prueba") as HTMLImageElement;
    expect(image.getAttribute("srcset")).toContain("image.tmdb.org");

    fireEvent.error(image);

    expect(image.getAttribute("srcset")).toBeNull();
    expect(image.src.startsWith("data:image/")).toBe(true);
  });
});
