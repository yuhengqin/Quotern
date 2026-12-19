import { createFileRoute } from '@tanstack/react-router';
import { TasksPage } from '../../../../../packages/dashboard/src/pages/TasksPage';
import { parseTaskSearch } from '../../../../../packages/dashboard/src/lib/task-page';
export const Route = createFileRoute('/tasks')({ validateSearch: parseTaskSearch, component: TasksPage });
