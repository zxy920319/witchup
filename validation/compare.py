"""Test driver only. The pinned legacy modules stay in a disposable directory."""
from pathlib import Path
import ctypes, json, os, subprocess, sys, tempfile, uuid

REV = "96d49c787e21f0d4d57f4f21fabd0e477ac00d46"
SCAN = Path("target/debug/examples/scan.exe").resolve(strict=True)
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.GetCompressedFileSizeW.restype = ctypes.c_uint32

def run(root):
    p = subprocess.run([SCAN], cwd=root, capture_output=True, check=True)
    return json.loads(p.stdout), p.stdout + p.stderr

def sample(root):
    long = root.joinpath(*(["中文路径" * 7] * 10))
    long.mkdir(parents=True)
    (long/"sample.db").write_bytes(b"fixture")
    (root/"denied").mkdir()
    (root/"denied"/"ignore").touch()
    (root/".disksense-hold").mkdir()
    (root/"first").write_bytes(b"repeat")
    (root/"second").write_bytes(b"repeat")
    (root/"link").hardlink_to(long/"sample.db")
    sparse = root/"sparse"
    sparse.touch()
    subprocess.run(["fsutil","sparse","setflag",sparse],check=True,capture_output=True)
    with sparse.open("r+b") as s:
        s.seek(1048576)
        s.write(b"x")
    subprocess.run(["fsutil","sparse","setrange",sparse,"0","1048576"],check=True,capture_output=True)
    assert kernel.GetCompressedFileSizeW(str(sparse),None)<1048576
    offline = root/"offline"
    offline.touch()
    assert kernel.SetFileAttributesW(str(offline),0x1000)
    return offline

def legacy(root):
    from witchup_vault import CDrive, engine
    dup = engine.Duplicates(0)
    protected = allocated = 0
    def observe(path,s):
        nonlocal protected, allocated
        dup.add(path,s)
        protected += engine.file_review(path,s.st_mtime,{}, {})[1]=="保护"
        allocated += kernel.GetCompressedFileSizeW(path,None)
    def listing(path):
        if Path(path).name == "denied":
            raise PermissionError()
        return os.scandir(path)
    try:
        summary=CDrive.collect(str(root),observe,listing)["summary"]
        summary[6]=0
        return dict(summary=summary,protected=protected,allocated=allocated,duplicates=len(dup.finish()))
    finally:
        dup.close()

def desktop(root, old, standard):
    # Create a sharing violation in the same subtree as the old injected refusal.
    # No ACL on the host or on supplied paths is changed.
    kernel.CreateFileW.restype=ctypes.c_void_p
    h=kernel.CreateFileW(str(root/"denied"/"ignore"),0x80000000,0,None,3,128,None)
    if h==ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        result=subprocess.check_output([SCAN.with_name("compare.exe")],cwd=root,text=True)
    finally:
        kernel.CloseHandle(ctypes.c_void_p(h))
    values=list(map(int,result.split()))
    print("isolated desktop",values)
    assert values==[old["summary"][1],old["summary"][0],standard,old["protected"],old["duplicates"]*2,1,1,1]

def profile():
    from witchup_vault import CDrive
    import time, hashlib
    class Counters(ctypes.Structure):
        _fields_ = [("size",ctypes.c_uint32), ("faults",ctypes.c_uint32),
                    ("peak",ctypes.c_size_t), ("working",ctypes.c_size_t),
                    ("other",ctypes.c_size_t*6)]
    with tempfile.TemporaryDirectory(prefix="probe057-") as temp:
        root=Path(temp)
        for i in range(512):
            (root/str(i)).write_bytes(i.to_bytes(4,"little")*16384)
        for trial in range(3):
            for mode in ("meta","hash"):
                samples=[]
                def observe(path,stats):
                    if mode=="hash":
                        with open(path,"rb") as f:
                            hashlib.file_digest(f,"sha256")
                    samples.append(time.perf_counter())
                start=time.perf_counter()
                old=CDrive.collect(str(root),observe)
                duration=time.perf_counter()-start
                assert old["summary"][:2]==[33554432,512] and len(samples)==512
                mem=Counters()
                ok=kernel.K32GetProcessMemoryInfo(ctypes.c_void_p(-1),ctypes.byref(mem),ctypes.sizeof(mem))
                assert ok
                print(f"legacy {trial} {mode} scan_ms={duration*1000:.2f} files_s={512/duration:.1f} end_ws_mib={mem.working/1048576:.2f}",flush=True)
            subprocess.run([SCAN.with_name("profile.exe")],cwd=root,check=True)

def main(repo):
    with tempfile.TemporaryDirectory() as dist:
        package=Path(dist)/"witchup_vault"
        package.mkdir()
        (package/"__init__.py").touch()
        for module in ("CDrive","DiskCare","advice","engine"):
            source=subprocess.check_output(["git","-C",repo,"show",f"{REV}:witchup_vault/{module}.py"])
            (package/f"{module}.py").write_bytes(source)
        sys.path.insert(0,dist)
        if "--profile" in sys.argv:
            profile()
            return
        for base in [None,Path("target").resolve()]:
            extended = "\\\\?\\" + str(base or tempfile.gettempdir())
            with tempfile.TemporaryDirectory(prefix="probe057-",dir=extended) as tmp:
                root=Path(tmp)
                offline=sample(root)
                try:
                    old=legacy(root)
                    new,_=run(root)
                    print("AV01",root.drive,old,{k:v for k,v in new.items() if k!="accesses"})
                    assert {k:new[k] for k in old}==old
                    if "--desktop" in sys.argv:
                        desktop(root,old,new["standard"])
                finally:
                    kernel.SetFileAttributesW(str(offline),128)

def privacy():
    with tempfile.TemporaryDirectory(prefix="probe057-") as tmp:
        root=Path(tmp)
        marker=uuid.uuid4().hex
        for directory in (".CoDeX/sessions","private"):
            folder=root/directory
            folder.mkdir(parents=True)
            (folder/marker).write_text(marker)
        subprocess.run(["cmd.exe","/d","/c","mklink","/J","alias","private"],cwd=root,capture_output=True,check=True)
        for i in range(2):
            (root/"visible").write_text(str(i))
            result,output=run(root)
            assert result["accesses"]==["","visible"] and marker.encode() not in output
            assert result["skips"]=={"excluded":2,"reparse":1}
        print("AV02 fresh and repeat",result)

if __name__=="__main__":
    main(sys.argv[1])
    if "--profile" not in sys.argv:
        privacy()
