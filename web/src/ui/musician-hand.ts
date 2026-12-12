import { Bone, Euler, Group, Material, MathUtils, SkinnedMesh } from "three";
import { clone } from "three/addons/utils/SkeletonUtils.js";

export const fingers = ["Thumb", "Index", "Middle", "Ring", "Little"] as const;
export type Finger = (typeof fingers)[number];

// Degrees relative to the open hand. Each digit bends from base to tip,
// with abduction and axial rotation at its base (including thumb opposition).
export function musicianHand(template: Group, side: "R" | "L", material: Material) {
  const model = clone(template);
  model.scale.x = side === "R" ? -1 : 1;
  const skin = model.getObjectByName("Hand") as SkinnedMesh;
  skin.material = material;
  const angles = new Euler();
  const joints = new Map(
    fingers.map((name) => {
      const chain = [1, 2, 3].map((i) => {
        const bone = model.getObjectByName(name + i) as Bone;
        const rest = bone.quaternion.clone().normalize();
        return (bend: number, spread = 0, twist = 0) => {
          angles.set(MathUtils.degToRad(bend), MathUtils.degToRad(twist), MathUtils.degToRad(spread), "ZYX");
          bone.quaternion.setFromEuler(angles).premultiply(rest);
        };
      });
      return [name, chain] as const;
    }),
  );
  function pose(name: Finger, base: number, middle: number, tip: number, spread = 0, twist = 0) {
    const [first, second, third] = joints.get(name)!;
    first(base, spread, twist);
    second(middle);
    third(tip);
  }
  return { model, pose };
}
