# RustyFiles attribution

The directory search pattern, Win32 enumeration and plain retry in src/listing.rs adapt [listing.rs](https://github.com/gelenmedya/rustyfiles/blob/76e90a074bd2736c75bd75fd30eada474cd88429/crates/rf-win/src/listing.rs) and [wide.rs](https://github.com/gelenmedya/rustyfiles/blob/76e90a074bd2736c75bd75fd30eada474cd88429/crates/rf-win/src/wide.rs) from rf-win at 76e90a074bd2736c75bd75fd30eada474cd88429. The port uses windows-sys, previously canonicalised verbatim paths and a drop guard. It omits network probing, link traversal, shell operations and volume-wide USN reads. The directory regression exercises empty, nested, excluded, linked and Unicode entries. The upstream application and its UI dependencies are not linked.

MIT License

Copyright (c) 2026 Özer Güzel (gelenmedya)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
