// Test-only launcher. WebView2 ignores environment flags in elevated apps.
// Run only the test package, as the same account with reduced privileges.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

static int matches(const wchar_t *name, const wchar_t *expected) {
    wchar_t value[64];
    DWORD size = GetEnvironmentVariableW(name, value, 64);
    return size && size < 64 && wcscmp(value, expected) == 0;
}

#define CHECK(call) do { if (!(call)) { \
    fprintf(stderr, "Upgrade launcher: %s failed (%lu)\n", #call, GetLastError()); \
    return 1; \
} } while (0)

int wmain(int argc, wchar_t **argv) {
    if (argc != 2 || !matches(L"GITHUB_ACTIONS", L"true") ||
        !matches(L"RUNNER_ENVIRONMENT", L"github-hosted") || !matches(L"QUOTERN_DEV_ISOLATED", L"1")) return 2;
    const wchar_t *file = wcsrchr(argv[1], L'\\');
    if (!file || (wcscmp(file + 1, L"Quotern.exe") &&
        (wcsncmp(file + 1, L"Quotern-", 8) || !wcsstr(file + 1, L"-portable.exe")))) return 2;

    // If the probe times out, its entire dedicated process tree must exit.
    HANDLE job = CreateJobObjectW(NULL, NULL);
    CHECK(job);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    CHECK(SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)));
    CHECK(AssignProcessToJobObject(job, GetCurrentProcess()));

    HANDLE self, user;
    // The new handle inherits this access mask. Only the restricted copy is modified.
    CHECK(OpenProcessToken(GetCurrentProcess(),
        TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY, &self));
    CHECK(CreateRestrictedToken(self, LUA_TOKEN, 0, NULL, 0, NULL, 0, NULL, &user));
    CloseHandle(self);
    BYTE sid[SECURITY_MAX_SID_SIZE];
    DWORD size = sizeof(sid);
    CHECK(CreateWellKnownSid(WinMediumLabelSid, NULL, sid, &size));
    TOKEN_MANDATORY_LABEL label = {{sid, SE_GROUP_INTEGRITY}};
    CHECK(SetTokenInformation(user, TokenIntegrityLevel, &label, (DWORD)sizeof(label) + size));

    STARTUPINFOW startup = {0};
    PROCESS_INFORMATION process = {0};
    startup.cb = sizeof(startup);
    // Keep the runner's desktop and the probe's pipes. The packaged GUI host
    // passes its stderr handle along to the Node runtime.
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    wchar_t station[256], desktop[256], full[514];
    CHECK(GetUserObjectInformationW(GetProcessWindowStation(), UOI_NAME, station, sizeof(station), &size));
    CHECK(GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), UOI_NAME, desktop, sizeof(desktop), &size));
    if (swprintf(full, 514, L"%ls\\%ls", station, desktop) < 0) return 2;
    startup.lpDesktop = full;
    CHECK(CreateProcessAsUserW(user, argv[1], NULL, NULL, NULL, TRUE, 0, NULL, NULL, &startup, &process));
    CloseHandle(user);
    CloseHandle(process.hThread);
    CHECK(WaitForSingleObject(process.hProcess, INFINITE) == WAIT_OBJECT_0);
    DWORD code;
    CHECK(GetExitCodeProcess(process.hProcess, &code));
    CloseHandle(process.hProcess);
    return (int)code;
}
