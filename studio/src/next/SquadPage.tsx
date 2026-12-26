import { Suspense } from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { WhileEngineAnswers } from '../components/WhileEngineAnswers';
import { lazyPage } from '../utils/lazyPage';

import { useStudio } from '../state/studioState';

const SquadHubView = lazyPage(() => import('../components/SquadHubView'));

/** The squad page of 9.1.0. */
export function SquadPage() {
  const { tab, notify, engineLost, pageLoading } = useStudio();
  return (
    <>{tab === 'squad' && (
        <ErrorBoundary name="Squad">
          <Suspense fallback={pageLoading}>
            <WhileEngineAnswers engineLost={engineLost}>
              <SquadHubView onToast={(message, tone) => notify(message, tone === 'error' ? 'error' : 'mint')} />
            </WhileEngineAnswers>
          </Suspense>
        </ErrorBoundary>
      )}</>
  );
}
