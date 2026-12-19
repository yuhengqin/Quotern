import { createFileRoute } from '@tanstack/react-router';
import { SubscriptionInsightsPage } from '../../../../../packages/dashboard/src/pages/SubscriptionInsightsPage';
export const Route = createFileRoute('/subscriptions')({ component: SubscriptionInsightsPage });
