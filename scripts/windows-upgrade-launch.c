// Test-only launcher. WebView2 ignores environment flags in elevated apps.
// Only lower this short-lived process's integrity. Keep the Windows account,
// desktop and file access of the runner so WebView2 and Node can start children.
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

    HANDLE self;
    CHECK(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_DEFAULT, &self));
    struct { TOKEN_MANDATORY_LABEL label; BYTE storage[SECURITY_MAX_SID_SIZE]; } current;
    DWORD size;
    CHECK(GetTokenInformation(self, TokenIntegrityLevel, &current, sizeof(current), &size));
    const DWORD level = *GetSidSubAuthority(current.label.Label.Sid, 0);
    if (level > SECURITY_MANDATORY_MEDIUM_RID) {
        BYTE sid[SECURITY_MAX_SID_SIZE];
        size = sizeof(sid);
        CHECK(CreateWellKnownSid(WinMediumLabelSid, NULL, sid, &size));
        TOKEN_MANDATORY_LABEL label = {{sid, SE_GROUP_INTEGRITY}};
        CHECK(SetTokenInformation(self, TokenIntegrityLevel, &label, (DWORD)sizeof(label) + size));
    }
    CHECK(GetTokenInformation(self, TokenIntegrityLevel, &current, sizeof(current), &size));
    DWORD reduced = *GetSidSubAuthority(current.label.Label.Sid, 0);
    fprintf(stderr, "Upgrade launcher integrity: %lu -> %lu\n", level, reduced);
    if (reduced > SECURITY_MANDATORY_MEDIUM_RID || reduced > level) return 2;
    CloseHandle(self);

    // Create the job with the same integrity as the processes it contains.
    // If the probe times out, its entire dedicated process tree must exit.
    HANDLE job = CreateJobObjectW(NULL, NULL);
    CHECK(job);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    CHECK(SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)));
    CHECK(AssignProcessToJobObject(job, GetCurrentProcess()));

    STARTUPINFOW startup = {0};
    PROCESS_INFORMATION process = {0};
    startup.cb = sizeof(startup);
    // Keep the runner's desktop and the probe's pipes. The packaged GUI host
    // passes its stderr handle along to the Node runtime.
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    CHECK(CreateProcessW(argv[1], NULL, NULL, NULL, TRUE, 0, NULL, NULL, &startup, &process));
    CloseHandle(process.hThread);
    CHECK(WaitForSingleObject(process.hProcess, INFINITE) == WAIT_OBJECT_0);
    DWORD code;
    CHECK(GetExitCodeProcess(process.hProcess, &code));
    CloseHandle(process.hProcess);
    return (int)code;
}
