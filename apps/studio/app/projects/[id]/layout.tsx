import type { ReactNode } from "react";
import { ProjectFrame } from "../../../components/ProjectFrame";

export default function Layout({ children }: { children: ReactNode }) { return <ProjectFrame>{children}</ProjectFrame>; }
