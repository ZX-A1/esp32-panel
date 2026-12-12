// Tiny launcher for the shared Node runtime.
// panel.exe / gateway.exe / control.exe all use this same binary and run
// <own-name>.bundle.cjs through the adjacent node.exe.
#define UNICODE
#include <windows.h>
#include <shellapi.h>
#include <process.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

static void die(const wchar_t *message) {
    fwprintf(stderr, L"launcher: %ls\n", message);
}

int main(void) {
    wchar_t exe[32768];
    DWORD n = GetModuleFileNameW(NULL, exe, (DWORD)(sizeof(exe) / sizeof(exe[0])));
    if (n == 0 || n >= (DWORD)(sizeof(exe) / sizeof(exe[0]))) {
        die(L"cannot resolve executable path");
        return 127;
    }

    wchar_t *slash = wcsrchr(exe, L'\\');
    if (!slash) {
        die(L"cannot resolve executable directory");
        return 127;
    }
    *slash = L'\0';
    wchar_t *name = slash + 1;
    size_t name_len = wcslen(name);
    if (name_len > 4 && _wcsicmp(name + name_len - 4, L".exe") == 0) {
        name[name_len - 4] = L'\0';
    }

    wchar_t node[32768];
    wchar_t script[32768];
    _snwprintf(node, sizeof(node) / sizeof(node[0]), L"%ls\\node.exe", exe);
    _snwprintf(script, sizeof(script) / sizeof(script[0]), L"%ls\\%ls.bundle.cjs", exe, name);
    node[(sizeof(node) / sizeof(node[0])) - 1] = L'\0';
    script[(sizeof(script) / sizeof(script[0])) - 1] = L'\0';

    if (GetFileAttributesW(node) == INVALID_FILE_ATTRIBUTES) {
        die(L"node.exe is missing next to this launcher");
        return 127;
    }
    if (GetFileAttributesW(script) == INVALID_FILE_ATTRIBUTES) {
        die(L"bundle file is missing next to this launcher");
        return 127;
    }

    int argc = 0;
    wchar_t **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) {
        die(L"cannot parse command line");
        return 127;
    }
    wchar_t **child = (wchar_t **)calloc((size_t)argc + 3, sizeof(wchar_t *));
    if (!child) {
        LocalFree(argv);
        die(L"out of memory");
        return 127;
    }
    child[0] = node;
    child[1] = script;
    for (int i = 1; i < argc; i++) child[i + 1] = argv[i];
    child[argc + 1] = NULL;

    intptr_t rc = _wspawnv(_P_WAIT, node, (const wchar_t *const *)child);
    LocalFree(argv);
    free(child);
    if (rc == -1) {
        die(L"failed to start node.exe");
        return 127;
    }
    return (int)rc;
}
