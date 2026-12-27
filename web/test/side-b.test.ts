import { readFileSync } from "node:fs";
import { Group, Mesh, Raycaster, ShaderMaterial, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { describe, expect, it } from "vitest";
import { arrangeSideB, daylight, rigStudio } from "../src/ui/side-b";

async function load(name: string) {
  const bytes = readFileSync(`src/ui/art/${name}.glb`);
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const { scene } = await loader.parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    "",
  );
  return scene;
}

async function loadRoom() {
  const scene = await load("side-b");
  const studio = rigStudio(scene);
  const part = (name: string) => scene.getObjectByName(name)!;
  const needle = (i: number) => part("Needle" + i).parent!.rotation.z;
  return { studio, part, needle };
}

describe("Side B", () => {
  it("fades in and out on local time without jumping at midnight", () => {
    const light = (hour: number, minute = 0) => daylight(new Date(2026, 5, 4, hour, minute));
    expect(light(23, 59)).toBe(light(0));
    expect(light(0)).toBe(0);
    expect(light(6, 45)).toBeCloseTo(0.5);
    expect(light(12)).toBe(1);
    expect(light(18, 15)).toBeCloseTo(0.5);
    expect(light(20)).toBe(0);
  });

  it("seats the output jack against the piano cheek in the live layout", async () => {
    const [room, piano] = await Promise.all([load("side-b"), load("miko")]);
    arrangeSideB(new Group(), new Group(), piano, new Group());
    piano.updateMatrixWorld(true);
    room.updateMatrixWorld(true);
    // Sight down the barrel. The black socket is 0.137 units deep, so
    // the mint cheek must sit between its front lip and its back face.
    const ray = new Raycaster(
      new Vector3(4.45, 3.283, 4.986),
      new Vector3(-0.071, 0, -0.9975).normalize(),
      0,
      1.1,
    );
    const [socket] = ray.intersectObject(room.getObjectByName("Paint")!);
    const [cheek] = ray.intersectObject(piano);
    expect(cheek.distance - socket.distance).toBeGreaterThan(0);
    expect(cheek.distance - socket.distance).toBeLessThan(0.137);
  });

  it("moves the right meters on the attack, ignoring future and muted notes", async () => {
    const { studio, needle } = await loadRoom();
    const hit = [{ time: 1, force: 0.82, voice: "kick" as const }];
    studio.update(0.9, true, [], [], hit);
    const rest = needle(2);
    studio.update(1.04, true, [], [], hit);
    expect(needle(0)).toBe(rest);
    expect(needle(1)).toBe(rest);
    expect(needle(2)).toBeLessThan(rest);
    expect(needle(3)).toBe(needle(2));
    expect(needle(4)).toBe(rest);
    expect(needle(5)).toBe(needle(2));
    studio.update(1.05, true, hit, [], []);
    expect(needle(2)).toBe(rest);
    expect(needle(4)).toBeLessThan(rest);
    studio.update(1.05, true, [], [], [], hit);
    expect(needle(2)).toBe(rest);
    expect(needle(3)).toBeLessThan(rest);
    expect(needle(4)).toBe(rest);
    expect(needle(5)).toBe(needle(3));
    studio.update(2, true, hit, [], []);
    expect(needle(4)).toBe(rest);
  });

  it("flicks the cat's ears after a loud crash, then settles without a lingering pose", async () => {
    const { studio, part } = await loadRoom();
    const head = part("Sleep") as Mesh;
    const twitch = () => (head.material as ShaderMaterial).uniforms.twitch.value;
    const crash = { time: 1, force: 0.92, voice: "crash" as const };
    studio.update(0.9, true, [crash], [], []);
    expect(twitch()).toBe(0);
    studio.update(1.18, true, [{ ...crash, voice: "ride" }, { ...crash, force: 0.4 }], [], []);
    expect(twitch()).toBe(0);
    studio.update(1.18, true, [crash], [], []);
    expect(twitch()).toBeCloseTo(1);
    studio.update(1.8, true, [crash], [], []);
    expect(twitch()).toBe(0);
    expect(head.rotation.z).toBeGreaterThan(0);
    studio.update(3.2, true, [crash], [], []);
    expect(head.rotation.z).toBe(0);
    studio.update(1.18, false, [crash], [], []);
    expect(twitch()).toBe(0);
  });

  it("can seek and return to the same room and resting pose", async () => {
    const { studio, part } = await loadRoom();
    const tally = (part("Tally") as Mesh).material as ShaderMaterial;
    const sample = (now: number, playing: boolean) => {
      studio.update(now, playing, [], [], []);
      return [part("Reel1").rotation.z, part("Sleep").position.y, part("Cat").scale.y, tally.uniforms.live.value];
    };
    const rest = sample(0, false);
    const playing = sample(0.84, true);
    playing.forEach((value, i) => expect(value).not.toBe(rest[i]));
    sample(12, true);
    expect(sample(0.84, true)).toEqual(playing);
    expect(sample(0, false)).toEqual(rest);
  });
});
