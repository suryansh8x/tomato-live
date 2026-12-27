import { AdminShell } from "./components/AdminShell";
import { Toasts } from "./components/ui";
import { useApp } from "./store";
import { LabView } from "./views/Lab";
import { OpsView } from "./views/Ops";
import { RiderView } from "./views/Rider";
import { TrackView } from "./views/Track";

export function App() {
  const { view } = useApp();
  if (view === "track") {
    return (
      <>
        <TrackView />
        <Toasts />
      </>
    );
  }
  if (view === "rider") {
    return (
      <>
        <RiderView />
        <Toasts />
      </>
    );
  }
  return <AdminShell>{view === "lab" ? <LabView /> : <OpsView />}</AdminShell>;
}
