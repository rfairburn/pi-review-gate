/** Windows native artifacts only. No path ancestry or operator ACL is inspected. */
export const WINDOWS_NATIVE_ARTIFACT_ACL_SCRIPT = `
$ErrorActionPreference='Stop'
$handle=[IntPtr]::Zero
$parentHandle=[IntPtr]::Zero
$native=$null
try {
  try { [Console]::InputEncoding=[Text.UTF8Encoding]::new($false) } catch { }
  $raw=[Console]::In.ReadToEnd()
  if($raw.Length -eq 0 -or $raw.Length -gt 8192){exit 2}
  $r=$raw|ConvertFrom-Json
  $p=[string]$r.path
  if($r.v -ne 1 -or $r.op -notin @('inspect','protect','create','remove','create-child','remove-file','consume-file') -or $r.kind -notin @('dir','file') -or $p -notmatch '^[A-Za-z]:[\\\\/]'){exit 2}
  if($r.op -ne 'create' -and ($r.artifact.dev -notmatch '^[1-9][0-9]{0,19}$' -or $r.artifact.ino -notmatch '^[1-9][0-9]{0,19}$')){exit 2}
  if($r.op -in @('create','remove','create-child','remove-file','consume-file') -and $r.kind -ne 'dir'){exit 2}
  if($r.op -eq 'create-child' -and $r.name -cnotmatch '^[a-z][a-z0-9-]{0,79}[.]json\\z'){exit 2}
  if($r.op -in @('remove-file','consume-file')){
    if($r.name -isnot [string] -or $r.name.Length -eq 0 -or $r.name.Length -gt 255 -or $r.name -match '[\\x00-\\x1f<>:"/\\\\|?*]|[. ]\\z'){exit 2}
    if($r.file.dev -notmatch '^[1-9][0-9]{0,19}$' -or $r.file.ino -notmatch '^[1-9][0-9]{0,19}$'){exit 2}
  }
  $name=[Reflection.AssemblyName]::new('PrgNativeArtifactAcl')
  if($PSVersionTable.PSEdition -eq 'Core'){$asm=[Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($name,[Reflection.Emit.AssemblyBuilderAccess]::Run)}else{$asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly($name,[Reflection.Emit.AssemblyBuilderAccess]::Run)}
  $t=$asm.DefineDynamicModule('Native').DefineType('PrgNativeArtifactAclNative',[Reflection.TypeAttributes]'Public, Sealed, Abstract')
  $a=[Reflection.MethodAttributes]'Public, Static, PinvokeImpl'; $ref=[IntPtr].MakeByRefType()
  foreach($d in @(
    @('kernel32.dll','CreateFileW',[IntPtr],[Type[]]@([string],[uint32],[uint32],[IntPtr],[uint32],[uint32],[IntPtr])),
    @('kernel32.dll','GetFileInformationByHandle',[bool],[Type[]]@([IntPtr],[byte[]])),
    @('kernel32.dll','GetFileInformationByHandleEx',[bool],[Type[]]@([IntPtr],[uint32],[byte[]],[uint32])),
    @('kernel32.dll','SetFileInformationByHandle',[bool],[Type[]]@([IntPtr],[uint32],[byte[]],[uint32])),
    @('kernel32.dll','CloseHandle',[bool],[Type[]]@([IntPtr])),
    @('kernel32.dll','LocalFree',[IntPtr],[Type[]]@([IntPtr])),
    @('advapi32.dll','GetSecurityInfo',[uint32],[Type[]]@([IntPtr],[uint32],[uint32],$ref,$ref,$ref,$ref,$ref)),
    @('advapi32.dll','SetSecurityInfo',[uint32],[Type[]]@([IntPtr],[uint32],[uint32],[IntPtr],[IntPtr],[IntPtr],[IntPtr])),
    @('advapi32.dll','GetSecurityDescriptorLength',[uint32],[Type[]]@([IntPtr])),
    @('ntdll.dll','NtCreateFile',[int],[Type[]]@($ref,[uint32],[IntPtr],[IntPtr],[IntPtr],[uint32],[uint32],[uint32],[uint32],[IntPtr],[uint32])),
    @('ntdll.dll','NtQueryDirectoryFile',[int],[Type[]]@([IntPtr],[IntPtr],[IntPtr],[IntPtr],[IntPtr],[IntPtr],[uint32],[uint32],[byte],[IntPtr],[byte])),
    @('ntdll.dll','NtSetInformationFile',[int],[Type[]]@([IntPtr],[IntPtr],[IntPtr],[uint32],[uint32]))
  )){
    $m=$t.DefinePInvokeMethod($d[1],$d[0],$a,[Reflection.CallingConventions]::Standard,$d[2],$d[3],[Runtime.InteropServices.CallingConvention]::Winapi,[Runtime.InteropServices.CharSet]::Unicode)
    $m.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
  }
  $native=$t.CreateType(); $z=[IntPtr]::Zero; $bad=[IntPtr]::new(-1)
  $current=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $access=0x20080
  if($r.op -eq 'protect'){$access=0x02000000}
  if($r.op -eq 'remove'){$access=0x30080}
  if($r.op -in @('create-child','consume-file')){$access=0x20082}
  function Zero-Buffer([int]$size){
    $ptr=[Runtime.InteropServices.Marshal]::AllocHGlobal($size);$memory.Add($ptr)
    [Runtime.InteropServices.Marshal]::Copy([byte[]]::new($size),0,$ptr,$size);return $ptr
  }
  # FILE_CREATE returns the creation handle. The protected descriptor is
  # installed as part of creation; a child is named relative to the bound root.
  function Open-ArtifactObject([IntPtr]$root,[string]$nt,[bool]$directory,[bool]$create){
    $memory=[Collections.Generic.List[IntPtr]]::new()
    try{
      $width=[IntPtr]::Size
      $text=[Runtime.InteropServices.Marshal]::StringToHGlobalUni($nt);$memory.Add($text)
      $unicode=Zero-Buffer (2*$width)
      [Runtime.InteropServices.Marshal]::WriteInt16($unicode,0,2*$nt.Length)
      [Runtime.InteropServices.Marshal]::WriteInt16($unicode,2,(2*$nt.Length)+2)
      [Runtime.InteropServices.Marshal]::WriteIntPtr($unicode,$width,$text)
      $sd=$z
      if($create){
        $inherit=if($directory){'OICI'}else{''}
        $descriptor=[Security.AccessControl.RawSecurityDescriptor]::new(('O:{0}D:P(A;{1};FA;;;{0})(A;{1};FA;;;SY)(A;{1};FA;;;BA)' -f $current,$inherit))
        $bytes=[byte[]]::new($descriptor.BinaryLength);$descriptor.GetBinaryForm($bytes,0)
        $sd=Zero-Buffer $bytes.Length;[Runtime.InteropServices.Marshal]::Copy($bytes,0,$sd,$bytes.Length)
      }
      $attrs=Zero-Buffer (6*$width)
      [Runtime.InteropServices.Marshal]::WriteInt32($attrs,0,6*$width)
      [Runtime.InteropServices.Marshal]::WriteIntPtr($attrs,$width,$root)
      [Runtime.InteropServices.Marshal]::WriteIntPtr($attrs,2*$width,$unicode)
      [Runtime.InteropServices.Marshal]::WriteInt32($attrs,3*$width,0x40)
      [Runtime.InteropServices.Marshal]::WriteIntPtr($attrs,4*$width,$sd)
      $ios=Zero-Buffer (2*$width)
      # FILE_DIRECTORY_FILE or FILE_NON_DIRECTORY_FILE, with synchronous IO
      # and no leaf reparse traversal. Existing files are opened with DELETE
      # and without FILE_SHARE_DELETE; no concurrent remover may claim this handle.
      $opts=if($directory){0x200021}else{0x200060}
      $disposition=if($create){2}else{1}
      $rights=if($create){0x120080}else{0x130180}
      $share=if($create){7}else{3}
      $created=$z
      if($native::NtCreateFile([ref]$created,$rights,$attrs,$ios,$z,0,$share,$disposition,$opts,$z,0) -ne 0){exit 6}
      return $created
    } finally {foreach($ptr in $memory){[Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)}}
  }
  function Read-Object([IntPtr]$h,[bool]$directory){
    if($h -eq $z -or $h -eq $bad){exit 6}
    $info=[byte[]]::new(52)
    if(-not $native::GetFileInformationByHandle($h,$info)){exit 3}
    $flags=[BitConverter]::ToUInt32($info,0)
    if(($flags -band 0x400) -ne 0 -or (($flags -band 0x10) -ne 0) -ne $directory){exit 5}
    $id=[string](([uint64][BitConverter]::ToUInt32($info,44) -shl 32) -bor [uint64][BitConverter]::ToUInt32($info,48))
    $volume=[string][BitConverter]::ToUInt32($info,28)
    $fileIdInfo=[byte[]]::new(24); $wideVolume=''
    if($native::GetFileInformationByHandleEx($h,18,$fileIdInfo,24)){$wideVolume=[string][BitConverter]::ToUInt64($fileIdInfo,0)}
    return @{ino=$id;volume=$volume;wideVolume=$wideVolume;info=$info}
  }
  function Matches-Object($facts,$expected){
    return $facts.ino -ceq [string]$expected.ino -and ($facts.volume -ceq [string]$expected.dev -or $facts.wideVolume -ceq [string]$expected.dev)
  }
  function Is-EmptyDirectory([IntPtr]$h){
    # Query one filename at a time through this exact directory handle. A
    # private protection write is allowed only on an empty directory, not an
    # original nonempty object reached by a different path at enumeration time.
    $memory=[Collections.Generic.List[IntPtr]]::new()
    try {
      $ios=Zero-Buffer (2*[IntPtr]::Size); $buffer=Zero-Buffer 1024
      $restart=[byte]1
      for($i=0;$i -lt 3;$i++){
        # FileNamesInformation. STATUS_NO_MORE_FILES is the only empty verdict.
        $status=$native::NtQueryDirectoryFile($h,$z,$z,$z,$ios,$buffer,1024,12,1,$z,$restart)
        if($status -eq -2147483642){return $true}
        if($status -ne 0){return $false}
        $len=[Runtime.InteropServices.Marshal]::ReadInt32($buffer,8)
        if($len -ne 2 -and $len -ne 4){return $false}
        $entry=[Runtime.InteropServices.Marshal]::PtrToStringUni([IntPtr]::Add($buffer,12),$len/2)
        if($entry -cne '.' -and $entry -cne '..'){return $false}
        $restart=[byte]0
      }
      return $false
    } finally {foreach($ptr in $memory){[Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)}}
  }
  $dir=$r.kind -eq 'dir'
  function Confirm-Creation {
    # This fixed marker is not a receipt or DACL proof. It lets the caller
    # report the exact requested artifact if later verification cannot finish.
    [Console]::Out.Write('PRG_NATIVE_ARTIFACT_CREATED:')
    [Console]::Out.Flush()
  }
  if($r.op -eq 'create'){
    $handle=Open-ArtifactObject $z ('\\??\\'+$p.Replace('/','\\')) $true $true
    Confirm-Creation
  }
  # OPEN_EXISTING | BACKUP_SEMANTICS | OPEN_REPARSE_POINT. Never follow the leaf.
  else{$handle=$native::CreateFileW($p,$access,7,$z,3,0x02200000,$z)}
  $facts=Read-Object $handle $dir
  if($r.op -ne 'create' -and -not (Matches-Object $facts $r.artifact)){exit 5}
  if($r.op -eq 'create-child'){
    $parentHandle=$handle; $handle=$z
    $handle=Open-ArtifactObject $parentHandle ([string]$r.name) $false $true
    Confirm-Creation
    $dir=$false; $facts=Read-Object $handle $dir
  }
  if($r.op -in @('remove-file','consume-file')){
    $parentHandle=$handle; $handle=$z
    $handle=Open-ArtifactObject $parentHandle ([string]$r.name) $false $false
    $facts=Read-Object $handle $false
    if(-not (Matches-Object $facts $r.file)){exit 5}
    if($r.op -eq 'consume-file'){
      if([BitConverter]::ToUInt32($facts.info,40) -ne 1){exit 5}
      # Retain the same exclusive, fixed sibling hard-link claim. Both the
      # file being linked and the destination directory are already bound.
      $claim='native-mcp-bootstrap.json.prg-consume-claim'
      $memory=[Collections.Generic.List[IntPtr]]::new()
      try {
        $width=[IntPtr]::Size
        $nameBytes=[Text.Encoding]::Unicode.GetBytes($claim)
        $nameOffset=2*$width+4; $length=$nameOffset+$nameBytes.Length
        $link=Zero-Buffer $length; $ios=Zero-Buffer (2*$width)
        [Runtime.InteropServices.Marshal]::WriteIntPtr($link,$width,$parentHandle)
        [Runtime.InteropServices.Marshal]::WriteInt32($link,2*$width,$nameBytes.Length)
        [Runtime.InteropServices.Marshal]::Copy($nameBytes,0,[IntPtr]::Add($link,$nameOffset),$nameBytes.Length)
        # FileLinkInformation, ReplaceIfExists=FALSE.
        if($native::NtSetInformationFile($handle,$ios,$link,$length,11) -ne 0){exit 6}
      } finally {foreach($ptr in $memory){[Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)}}
      if(-not $native::SetFileInformationByHandle($handle,4,[byte[]]@(1),1)){exit 6}
      if(-not $native::CloseHandle($handle)){exit 6}; $handle=$z
      $handle=Open-ArtifactObject $parentHandle $claim $false $false
      if(-not (Matches-Object (Read-Object $handle $false) $r.file)){exit 5}
    }
    if(-not $native::SetFileInformationByHandle($handle,4,[byte[]]@(1),1)){exit 6}
    if(-not $native::CloseHandle($handle)){exit 6}; $handle=$z
    exit 0
  }
  if($r.op -eq 'remove'){
    # FileDispositionInfo removes only this handle's object and NTFS refuses
    # a nonempty directory. There is no second path lookup or recursive cleanup.
    if(-not $native::SetFileInformationByHandle($handle,4,[byte[]]@(1),1)){exit 6}
    exit 0
  }
  $size=0L
  if(-not $dir){
    $info=$facts.info
    if([BitConverter]::ToUInt32($info,40) -ne 1){exit 5}
    $size=([int64][BitConverter]::ToUInt32($info,32) * 4294967296L)+[int64][BitConverter]::ToUInt32($info,36)
  }
  function Read-Descriptor {
    $own=$z;$group=$z;$dacl=$z;$sacl=$z;$sd=$z
    if($native::GetSecurityInfo($handle,1,5,[ref]$own,[ref]$group,[ref]$dacl,[ref]$sacl,[ref]$sd) -ne 0){throw 'read'}
    try{
      $len=[int]$native::GetSecurityDescriptorLength($sd)
      if($len -le 0 -or $len -gt 65536){throw 'length'}
      $bytes=[byte[]]::new($len);[Runtime.InteropServices.Marshal]::Copy($sd,$bytes,0,$len)
      return [Security.AccessControl.RawSecurityDescriptor]::new($bytes,0)
    }finally{[void]$native::LocalFree($sd)}
  }
  $descriptor=Read-Descriptor
  $entryCount=-1
  if($r.op -eq 'protect'){
    if($dir){
      if(-not (Is-EmptyDirectory $handle)){exit 5}
      $entryCount=0
    }elseif($size -ne 0){exit 5}
    $resetOwner=$descriptor.Owner.Value -ne $current
    if($resetOwner -and $descriptor.Owner.Value -ne 'S-1-5-32-544'){exit 5}
    $inherit=if($dir){'OICI'}else{''}
    $new=[Security.AccessControl.RawSecurityDescriptor]::new(('D:P(A;{0};FA;;;{1})(A;{0};FA;;;SY)(A;{0};FA;;;BA)' -f $inherit,$current))
    $aclBytes=[byte[]]::new($new.DiscretionaryAcl.BinaryLength);$new.DiscretionaryAcl.GetBinaryForm($aclBytes,0)
    $aclMem=[Runtime.InteropServices.Marshal]::AllocHGlobal($aclBytes.Length); $ownerMem=$z
    try{
      [Runtime.InteropServices.Marshal]::Copy($aclBytes,0,$aclMem,$aclBytes.Length)
      $mask=[uint32]2147483652
      if($resetOwner){
        $sid=[Security.Principal.SecurityIdentifier]::new($current); $sidBytes=[byte[]]::new($sid.BinaryLength); $sid.GetBinaryForm($sidBytes,0)
        $ownerMem=[Runtime.InteropServices.Marshal]::AllocHGlobal($sidBytes.Length)
        [Runtime.InteropServices.Marshal]::Copy($sidBytes,0,$ownerMem,$sidBytes.Length); $mask=$mask -bor 1
      }
      if($native::SetSecurityInfo($handle,1,$mask,$ownerMem,$z,$aclMem,$z) -ne 0){exit 6}
    }finally{
      [Runtime.InteropServices.Marshal]::FreeHGlobal($aclMem)
      if($ownerMem -ne $z){[Runtime.InteropServices.Marshal]::FreeHGlobal($ownerMem)}
    }
    $descriptor=Read-Descriptor
  }
  $allow=0;$deny=0;$other=0;$aces=@()
  foreach($ace in $descriptor.DiscretionaryAcl){
    $type=[int]$ace.AceType
    if($type -eq 0){$allow++;$grant='allow'}elseif($type -eq 1){$deny++;$grant='deny'}else{$other++;continue}
    $af=[int]$ace.AceFlags
    $aces+=[pscustomobject]@{sid=$ace.SecurityIdentifier.Value;aceType=$grant;rights=([int64]$ace.AccessMask -band 4294967295L);inherit=((($af -band 2) -shr 1) -bor (($af -band 1) -shl 1));propagate=(($af -band 12) -shr 2);inherited=(($af -band 16) -ne 0)}
  }
  $control=[int]$descriptor.ControlFlags
  # The descriptor proof is intentionally scoped to this object and says
  # nothing about a parent; the shared evidence shape requires these fields.
  $e=[pscustomobject]@{isDirectory=$dir;isReparsePoint=$false;entryCount=$entryCount;fileLength=$size;ownerSid=$descriptor.Owner.Value;daclPresent=((($control -band 4) -ne 0) -and $null -ne $descriptor.DiscretionaryAcl);daclProtected=(($control -band 4096) -ne 0);daclAceCount=($allow+$deny+$other);daclAllowCount=$allow;daclDenyCount=$deny;daclOtherCount=$other;aces=[object[]]@($aces);parentExists=$true;parentIsReparsePoint=$false}
  [Console]::Out.Write(([pscustomobject]@{v=1;ok=$true;currentSid=$current;evidence=$e;identity=@{ino=$facts.ino;volume=$facts.volume;wideVolume=$facts.wideVolume}}|ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
  exit 0
} catch { exit 3 } finally {
  if($null -ne $native -and $handle -ne [IntPtr]::Zero -and $handle -ne [IntPtr]::new(-1)){[void]$native::CloseHandle($handle)}
  if($null -ne $native -and $parentHandle -ne [IntPtr]::Zero){[void]$native::CloseHandle($parentHandle)}
}
`;
