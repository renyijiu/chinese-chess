"use client";

/* oxlint-disable react/no-unknown-property -- R3F scene graph props are valid custom JSX properties. */

import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

export type BoardView = "battle" | "overhead";
export type BoardViewSide = "red" | "black";

function CameraRig({
  reducedMotion,
  side,
  view,
}: {
  reducedMotion: boolean;
  side: BoardViewSide;
  view: BoardView;
}) {
  const { camera, invalidate, size } = useThree();
  const moving = useRef(true);
  const firstFrame = useRef(true);
  const destination = useMemo(() => {
    const narrowViewport = size.width / Math.max(size.height, 1) < 0.86;
    if (view === "overhead") {
      return new THREE.Vector3(0, narrowViewport ? 31.5 : 23.5, side === "red" ? 0.001 : -0.001);
    }
    const redDestination = narrowViewport
      ? new THREE.Vector3(13.9, 12.15, 18.3)
      : new THREE.Vector3(9.45, 7.75, 12.75);
    return side === "red"
      ? redDestination
      : new THREE.Vector3(-redDestination.x, redDestination.y, -redDestination.z);
  }, [side, size.height, size.width, view]);

  useEffect(() => {
    camera.up.set(
      0,
      view === "overhead" ? 0 : 1,
      view === "overhead" ? (side === "red" ? -1 : 1) : 0,
    );
    if (reducedMotion) {
      camera.position.copy(destination);
      camera.lookAt(0, 0.45, 0);
      moving.current = false;
    } else {
      moving.current = true;
      firstFrame.current = true;
    }
    invalidate();
  }, [camera, destination, invalidate, reducedMotion, side, view]);

  useFrame((_, delta) => {
    if (!moving.current) return;
    camera.position.lerp(destination, firstFrame.current ? 0 : 1 - Math.exp(-delta * 3.5));
    firstFrame.current = false;
    camera.lookAt(0, 0.45, 0);
    moving.current = camera.position.distanceTo(destination) >= 0.025;
    if (moving.current) invalidate();
  });

  return null;
}

export function BoardCamera({
  autoTour,
  reducedMotion,
  side,
  view,
}: {
  autoTour: boolean;
  reducedMotion: boolean;
  side: BoardViewSide;
  view: BoardView;
}) {
  const { camera, events, get, gl, invalidate, set } = useThree();
  const domElement = (events.connected as HTMLElement | undefined) ?? gl.domElement;
  const controls = useMemo(() => new OrbitControls(camera), [camera]);

  useFrame(() => {
    if (controls.enabled) controls.update();
  }, -1);

  useEffect(() => {
    controls.connect(domElement);
    const onChange = () => invalidate();
    controls.addEventListener("change", onChange);
    const previous = get().controls;
    set({ controls });
    return () => {
      controls.removeEventListener("change", onChange);
      set({ controls: previous });
      controls.dispose();
    };
  }, [controls, domElement, get, invalidate, set]);

  return (
    <>
      <CameraRig reducedMotion={reducedMotion} side={side} view={view} />
      <primitive
        object={controls}
        autoRotate={autoTour && view === "battle"}
        autoRotateSpeed={0.35}
        dampingFactor={0.05}
        enableDamping
        maxDistance={34}
        // Overhead uses Z as up; the battle view's Y-up limit fights its destination.
        maxPolarAngle={view === "overhead" ? Math.PI : Math.PI * 0.48}
        minDistance={10}
        minPolarAngle={0.08}
        target={[0, 0.45, 0]}
      />
    </>
  );
}
