import { beforeEach, describe, expect, it, vi } from "vitest";

const sharpCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("sharp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sharp")>();
  const wrapped = ((...args: Parameters<typeof actual.default>) => {
    sharpCalls.count += 1;
    return actual.default(...args);
  }) as typeof actual.default;
  return { default: wrapped };
});

const { default: sharp } = await import("sharp");
const { detectPhotonRasterFormat, validatePhotonImage } = await import(
  "../../services/photon/media.js"
);

const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2"/></svg>',
);

async function raster(format: "png" | "jpeg" | "webp" | "gif") {
  const image = await sharp({
    create: { width: 2, height: 2, channels: 3, background: "white" },
  })
    .toFormat(format)
    .toBuffer();
  sharpCalls.count = 0;
  return image;
}

describe("Photon image input validation", () => {
  beforeEach(() => {
    sharpCalls.count = 0;
  });

  it("identifies each allowed raster format from its file signature", async () => {
    for (const format of ["png", "jpeg", "webp", "gif"] as const) {
      expect(detectPhotonRasterFormat(await raster(format))).toBe(format);
    }
    expect(detectPhotonRasterFormat(svg)).toBeNull();
    // Signatures compare raw bytes: setting the high bit of each byte must not
    // read as the ASCII signature.
    const highBit = (text: string, tail: Buffer = Buffer.alloc(8)) =>
      Buffer.concat([Buffer.from([...Buffer.from(text, "latin1")].map(byte => byte | 0x80)), tail]);
    expect(detectPhotonRasterFormat(highBit("GIF89a"))).toBeNull();
    expect(detectPhotonRasterFormat(highBit("GIF87a"))).toBeNull();
    expect(detectPhotonRasterFormat(Buffer.concat([highBit("RIFF", Buffer.alloc(4)), highBit("WEBP")]))).toBeNull();
    expect(detectPhotonRasterFormat(Buffer.alloc(0))).toBeNull();
  });

  it("refuses SVG bytes declared as a raster type before decoding", async () => {
    await expect(validatePhotonImage(svg, "image/png")).rejects.toThrow(
      "declared",
    );
    expect(sharpCalls.count).toBe(0);
  });

  it("refuses image types outside the raster allowlist before decoding", async () => {
    await expect(validatePhotonImage(svg, "image/svg+xml")).rejects.toThrow(
      "allowed raster format",
    );
    expect(sharpCalls.count).toBe(0);
    const png = await raster("png");
    await expect(validatePhotonImage(png, "image/bmp")).rejects.toThrow(
      "allowed raster format",
    );
    expect(sharpCalls.count).toBe(0);
  });

  it("refuses high-bit look-alike signatures before decoding", async () => {
    const lookAlike = Buffer.concat([Buffer.from([0xc7, 0xc9, 0xc6, 0xb8, 0xb9, 0xe1]), svg]);
    await expect(validatePhotonImage(lookAlike, "image/gif")).rejects.toThrow(
      "declared",
    );
    expect(sharpCalls.count).toBe(0);
  });

  it("refuses a raster whose signature does not match the declared type", async () => {
    const png = await raster("png");
    await expect(validatePhotonImage(png, "image/gif")).rejects.toThrow(
      "declared",
    );
    expect(sharpCalls.count).toBe(0);
  });

  it("decodes allowed raster images that match the declared type", async () => {
    const png = await raster("png");
    const jpeg = await raster("jpeg");
    await validatePhotonImage(png, "image/png");
    await validatePhotonImage(jpeg, "image/jpg");
    expect(sharpCalls.count).toBe(2);
  });
});
