import './styles/studio.css';
import './next/next.css';
import { StudioProvider } from './state/studioState';
import { Shell } from './next/Shell';
import { Dialogs } from './next/Dialogs';

export function App() {
  return (
    <StudioProvider>
      <Shell />
      <Dialogs />
    </StudioProvider>
  );
}